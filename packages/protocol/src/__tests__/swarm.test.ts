/**
 * Pure protocol contract tests for `packages/protocol/src/swarm.ts` (OCV5-852).
 *
 * Run: npx tsx --test packages/protocol/src/__tests__/swarm.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  SWARM_COMPACT_BRIEF_MAX_CHARS,
  type SwarmSnapshot,
  clampSwarmMarkdownText,
  clampTextClosingCodeFence,
  collectSwarmCodeRanges,
  compactSwarmSnapshotToByteBudget,
  extractSwarmMentions,
  isSwarmBriefPost,
  isSwarmSnapshot,
  mergeSwarmSnapshotsStrict,
  normalizeSwarmBoardPost,
  parseSwarmSlashCommand,
  scanSwarmMentionSpans,
} from '../swarm.js'
import {
  extractSwarmSteerIdempotencyKey,
  normalizeSwarmIdempotencyKey,
} from '../swarmIdempotency.js'
import { reduceLiveFrames, serveLiveUnits } from '../liveUnits.js'
import { OutboundContentBlock } from '../frames.js'
import { Value } from '@sinclair/typebox/value'

describe('parseSwarmSlashCommand', () => {
  it('matches /swarm and /swarm-playbook with or without task text and rejects lookalikes', () => {
    assert.deepEqual(parseSwarmSlashCommand('/swarm'), { matched: true, task: '' })
    assert.deepEqual(parseSwarmSlashCommand('  /SWARM  '), { matched: true, task: '' })
    assert.deepEqual(parseSwarmSlashCommand('/swarm 重构状态机'), { matched: true, task: '重构状态机' })
    assert.deepEqual(parseSwarmSlashCommand('/swarm-playbook'), { matched: true, task: '' })
    assert.deepEqual(parseSwarmSlashCommand('/SWARM-PLAYBOOK 架构深度体检 审查鉴权'), {
      matched: true,
      task: '架构深度体检 审查鉴权',
    })
    assert.deepEqual(parseSwarmSlashCommand('/swarm-playbook\nline1\nline2'), {
      matched: true,
      task: 'line1\nline2',
    })

    assert.equal(parseSwarmSlashCommand('/swarming hello'), null)
    assert.equal(parseSwarmSlashCommand('/swarm-playbooks test'), null)
    assert.equal(parseSwarmSlashCommand('/swarm-steer @worker hi'), null)
    assert.equal(parseSwarmSlashCommand('please run /swarm'), null)
    assert.equal(parseSwarmSlashCommand(''), null)
  })
})

describe('SwarmMemberSnapshot backwards-compatible optional telemetry & workspace fields', () => {
  it('accepts legacy snapshots missing optional fields and preserves new fields across merge & compaction', () => {
    const legacySnap: SwarmSnapshot = {
      swarmId: '11111111-1111-4111-8111-111111111111',
      title: 'Legacy',
      phase: 'running',
      revision: 1,
      updatedAt: 1000,
      members: [
        {
          name: 'coordinator',
          role: 'coordinator',
          status: 'waiting',
          stepCount: 2,
          unreadCount: 0,
        },
      ],
      channels: [{ name: 'main', memberCount: 1, postCount: 0 }],
      posts: [],
      totalPosts: 0,
    }
    assert.equal(isSwarmSnapshot(legacySnap), true)

    const enrichedSnap: SwarmSnapshot = {
      ...legacySnap,
      revision: 2,
      updatedAt: 2000,
      members: [
        {
          name: 'worker-a',
          role: 'worker',
          status: 'working',
          workspace: 'share',
          workspaceBranch: 'oc-swarm/worker-a',
          workspacePath: '.oc-swarm-worktrees/11111111/worker-a',
          stepCount: 5,
          unreadCount: 0,
          inputTokens: 1200,
          outputTokens: 350,
          cacheReadTokens: 84_000,
          thinkingTokens: 1_950,
          toolCalls: 7,
        },
      ],
      posts: [{ seq: 1, agent: 'worker-a', text: '进度汇报', channel: 'main', mentions: [] }],
      totalPosts: 1,
      postsMode: 'delta',
      deltaBaseSeq: 0,
    }
    assert.equal(isSwarmSnapshot(enrichedSnap), true)

    const merged = mergeSwarmSnapshotsStrict(legacySnap, enrichedSnap)
    assert.equal(merged.ok, true)
    if (merged.ok) {
      const w = merged.snapshot.members[0]!
      assert.equal(w.cacheReadTokens, 84_000)
      assert.equal(w.thinkingTokens, 1_950)
      assert.equal(w.workspaceBranch, 'oc-swarm/worker-a')
      assert.equal(w.workspacePath, '.oc-swarm-worktrees/11111111/worker-a')
    }

    const compacted = compactSwarmSnapshotToByteBudget(enrichedSnap, 13_000)
    assert.equal(compacted.members[0]?.cacheReadTokens, 84_000)
    assert.equal(compacted.members[0]?.thinkingTokens, 1_950)
    assert.equal(compacted.members[0]?.workspaceBranch, 'oc-swarm/worker-a')
    assert.equal(compacted.members[0]?.workspacePath, '.oc-swarm-worktrees/11111111/worker-a')
  })
})

describe('extractSwarmMentions (OCV5-932 Defect #3A)', () => {
  it('extracts @b1-integrator from real #48 handoff text while ignoring `@openclaude/protocol` and scoped paths', () => {
    const post48 = [
      '@b1-integrator [done] 前端切片已完成，契约对齐 `` `@openclaude/protocol` `` 与 `@openclaude/protocol` 导出。',
      '同时检查了 @openclaude/protocol/browser、@sinclair/typebox 与 @types/node 类型引用，请 @b1-integrator 处理合入。',
    ].join('\n')
    assert.deepEqual(extractSwarmMentions(post48), ['b1-integrator'])
  })

  it('strips triple-backtick and tilde fenced code blocks and inline code spans before matching mentions', () => {
    const fenced = [
      '请 @verifier 复核以下示例（不要唤醒代码里的成员）：',
      '```ts',
      '// @all @coordinator @worker-1',
      'const pkg = "@openclaude/protocol"',
      '```',
      '~~~bash',
      'echo "@all @slice-gw-wake"',
      '~~~',
      '> ```json',
      '> { "mention": "@coordinator" }',
      '> ```',
      '行内代码 `@worker`、`foo @all bar` 以及 ```@worker-2``` 同样不应触发提及。',
    ].join('\n')
    assert.deepEqual(extractSwarmMentions(fenced), ['verifier'])
  })

  it('rejects plain npm scoped packages and emails while preserving valid mentions & Chinese punctuation', () => {
    assert.deepEqual(
      extractSwarmMentions('依赖 @openclaude/protocol, @sinclair/typebox, @types/node, @scope/pkg-a/sub'),
      [],
    )
    assert.deepEqual(
      extractSwarmMentions('联系 a.b@example.com 或 dev+ops@company.org 或 foo_bar@test.io'),
      [],
    )
    assert.deepEqual(
      extractSwarmMentions(
        '请 @b1-integrator 处理；抄送（@worker、@worker-1）与请@coordinator确认 @all 广播到 @#channel-1.',
      ),
      ['b1-integrator', 'worker', 'worker-1', 'coordinator', 'all', '#channel-1'],
    )
  })

  it('processes adversarial unmatched backticks in linear time without catastrophic backtracking', () => {
    const pathological = `${Array.from({ length: 1500 }, (_, i) => '`'.repeat((i % 4) + 1)).join('x')} @b1-integrator`
    const t0 = Date.now()
    const mentions = extractSwarmMentions(pathological)
    const elapsed = Date.now() - t0
    assert.equal(mentions.includes('b1-integrator'), true)
    assert.equal(elapsed < 200, true)
  })

  it('computes exact mention spans for @@reviewer and trailing-hyphen member names (@all-, @worker-)', () => {
    const text = '复核 @@reviewer 以及 @all- 与 @worker- 和 @#chan-1.'
    const spans = scanSwarmMentionSpans(text)
    assert.deepEqual(
      spans.map((s) => ({ raw: s.raw, kind: s.kind, target: s.target, sliced: text.slice(s.start, s.end) })),
      [
        { raw: '@reviewer', kind: 'mention', target: 'reviewer', sliced: '@reviewer' },
        { raw: '@all-', kind: 'mention', target: 'all-', sliced: '@all-' },
        { raw: '@worker-', kind: 'mention', target: 'worker-', sliced: '@worker-' },
        { raw: '@#chan-1', kind: 'channel_mention', target: 'chan-1', sliced: '@#chan-1' },
      ],
    )
    assert.deepEqual(extractSwarmMentions(text), ['reviewer', 'all-', 'worker-', '#chan-1'])
  })
})

describe('OCV5-945: SwarmBoardPost.kind, preservedDirtyWorktrees, brief-first 13KB compaction, and Markdown fence closure', () => {
  it('preserves kind and preservedDirtyWorktrees across normalize/merge/compact while staying 100% backwards-compatible', () => {
    const base: SwarmSnapshot = {
      swarmId: '22222222-2222-4222-8222-222222222222',
      title: 'Proto Contract',
      phase: 'running',
      revision: 1,
      updatedAt: 1000,
      members: [{ name: 'coordinator', role: 'coordinator', status: 'working', stepCount: 1, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 1 }],
      posts: [{ seq: 1, agent: 'coordinator', text: '@worker-a 初始派单', kind: 'brief', mentions: ['worker-a'] }],
      totalPosts: 1,
      preservedDirtyWorktrees: ['/wt/dirty-a', '/wt/dirty-a', ' /wt/dirty-b '],
    }
    assert.equal(isSwarmSnapshot(base), true)
    assert.equal(isSwarmSnapshot({ ...base, preservedDirtyWorktrees: [123] as unknown as string[] }), false)

    // Delta without preservedDirtyWorktrees inherits prior dirty worktrees and prior post kind
    const delta: SwarmSnapshot = {
      ...base,
      revision: 2,
      updatedAt: 2000,
      posts: [{ seq: 2, agent: 'worker-a', text: '@integrator [done] 完成切片', kind: 'post', mentions: ['integrator'] }],
      totalPosts: 2,
      postsMode: 'delta',
      deltaBaseSeq: 1,
      preservedDirtyWorktrees: undefined,
    }
    const merged = mergeSwarmSnapshotsStrict(base, delta)
    assert.equal(merged.ok, true)
    if (merged.ok) {
      assert.deepEqual(merged.snapshot.preservedDirtyWorktrees, ['/wt/dirty-a', '/wt/dirty-b'])
      assert.equal(merged.snapshot.posts[0]?.kind, 'brief')
      assert.equal(merged.snapshot.posts[1]?.kind, 'post')

      const compacted = compactSwarmSnapshotToByteBudget(merged.snapshot, 13_000)
      assert.deepEqual(compacted.preservedDirtyWorktrees, ['/wt/dirty-a', '/wt/dirty-b'])
      assert.equal(compacted.posts[0]?.kind, 'brief')
      assert.equal(compacted.posts[1]?.kind, 'post')

      // Explicit empty preservedDirtyWorktrees clears previous dirty list
      const cleared = mergeSwarmSnapshotsStrict(merged.snapshot, {
        ...merged.snapshot,
        revision: 3,
        updatedAt: 3000,
        preservedDirtyWorktrees: [],
      })
      assert.equal(cleared.ok, true)
      if (cleared.ok) assert.equal(cleared.snapshot.preservedDirtyWorktrees, undefined)
    }
  })

  it('folds explicit kind==="brief" posts to <=180 chars first without mis-folding unmarked coordinator replies', () => {
    const hugeBriefBody = '详细任务约束与边界说明，禁止触碰无关目录，请严格完成本切片单测与类型检查。\n'.repeat(80)
    const briefA = `@worker-a 你负责协议层切片\n\`\`\`bash\ncd /workspace && npm test\n\`\`\`\n${hugeBriefBody}`
    const briefB = `@worker-b 你负责前端交互切片\n### 必达修复清单\n${hugeBriefBody}`
    const unmarkedCoordReply = `@reviewer 验收复核说明：${'已完成全部核验步骤，'.repeat(32)}release-result.json`
    const doneConclusion = [
      '@coordinator [done] 全套合并与门禁验证已 100% 通过：',
      '```json',
      '{"protocolTests": 18, "gatewayTests": 42, "ratchet": "PASS", "commit": "abc1234"}',
      '```',
      '所有零交集分支均已无冲突合入并通过增量类型检查与治理快门，无残留脏工作树。',
    ].join('\n')

    assert.equal(isSwarmBriefPost({ kind: 'brief' }), true)
    assert.equal(isSwarmBriefPost({ kind: undefined }), false)
    assert.equal(isSwarmBriefPost({ kind: 'post' }), false)
    assert.equal(isSwarmBriefPost({ kind: 'control' }), false)

    const snap: SwarmSnapshot = {
      swarmId: '33333333-3333-4333-8333-333333333333',
      title: '13KB Brief-First Compaction',
      phase: 'completed',
      revision: 9,
      updatedAt: 9000,
      members: [
        { name: 'coordinator', role: 'coordinator', status: 'waiting', stepCount: 4, unreadCount: 0 },
        { name: 'worker-a', role: 'worker', status: 'killed', stepCount: 12, unreadCount: 0 },
        { name: 'worker-b', role: 'worker', status: 'killed', stepCount: 10, unreadCount: 0 },
        { name: 'integrator', role: 'verifier', status: 'killed', stepCount: 8, unreadCount: 0 },
      ],
      channels: [{ name: 'main', memberCount: 4, postCount: 4 }],
      posts: [
        { seq: 1, agent: 'coordinator', text: briefA, kind: 'brief', mentions: ['worker-a'] },
        { seq: 2, agent: 'coordinator', text: briefB, kind: 'brief', mentions: ['worker-b'] },
        { seq: 3, agent: 'coordinator', text: unmarkedCoordReply, mentions: ['reviewer'] },
        { seq: 4, agent: 'integrator', text: doneConclusion, kind: 'post', mentions: ['coordinator'] },
      ],
      totalPosts: 4,
    }

    const rawEnvelopeBytes = Buffer.byteLength(
      JSON.stringify({ swarmId: snap.swarmId, title: snap.title, phase: snap.phase, snapshot: snap }),
      'utf8',
    )
    assert.ok(rawEnvelopeBytes > 13_000, `expected raw fixture (${rawEnvelopeBytes}B) > 13KB`)

    const compacted = compactSwarmSnapshotToByteBudget(snap, 13_000)
    const compactedBytes = Buffer.byteLength(
      JSON.stringify({
        swarmId: compacted.swarmId,
        title: compacted.title,
        phase: compacted.phase,
        snapshot: compacted,
      }),
      'utf8',
    )
    assert.ok(compactedBytes <= 13_000, `compacted (${compactedBytes}B) must fit <= 13KB`)
    assert.ok(compacted.posts[0]!.text.length <= SWARM_COMPACT_BRIEF_MAX_CHARS)
    assert.ok(compacted.posts[0]!.text.startsWith('@worker-a'))
    assert.ok(compacted.posts[1]!.text.length <= SWARM_COMPACT_BRIEF_MAX_CHARS)
    assert.ok(compacted.posts[1]!.text.startsWith('@worker-b'))
    assert.equal(compacted.posts[2]!.text, unmarkedCoordReply, 'unmarked coordinator reply must NOT be mis-folded!')
    assert.equal(compacted.posts[3]!.text, doneConclusion, '[done] conclusion must remain 100% untruncated!')
  })

  it('auto-closes unclosed Markdown ``` and ~~~ code fences when truncating long posts', () => {
    const longCodePost = [
      '阶段验证结论如下：',
      '```ts',
      ...Array.from({ length: 40 }, (_, i) => `export const line_${i} = "value_${i}_padding_text";`),
      '```',
      '尾部说明文字',
    ].join('\n')

    for (const budget of [80, 160, 320, 600]) {
      const clamped = clampSwarmMarkdownText(longCodePost, budget)
      assert.ok(clamped.length <= budget, `clamped length ${clamped.length} must stay <= ${budget}`)
      assert.ok(clamped.endsWith('\n```'), `truncated code block at budget=${budget} must close fence: ${clamped}`)
      // Verify trailing prose appended after `clamped` is NOT swallowed inside an unclosed code range!
      const probe = `${clamped}\n@verifier`
      assert.deepEqual(extractSwarmMentions(probe), ['verifier'])
      const ranges = collectSwarmCodeRanges(clamped)
      assert.equal(ranges.length, 1)
    }

    const tildePost = ['说明：', '~~~bash', ...Array.from({ length: 20 }, (_, i) => `echo step_${i}`), '~~~'].join('\n')
    const clampedTilde = clampTextClosingCodeFence(tildePost, 64)
    assert.ok(clampedTilde.length <= 64)
    assert.ok(clampedTilde.endsWith('\n~~~'))
  })

  it('B13 + NIT-4: preserves SwarmBoardPost.control across normalize/merge/compact and syncs frames.ts TypeBox schema', () => {
    const targetsArr = ['worker-a', 'worker-b']
    const base: SwarmSnapshot = {
      swarmId: '44444444-4444-4444-8444-444444444444',
      title: 'Trusted Control & Wire Parity',
      phase: 'running',
      revision: 1,
      updatedAt: 1000,
      members: [{ name: 'coordinator', role: 'coordinator', status: 'waiting', stepCount: 1, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 2 }],
      posts: [
        {
          seq: 1,
          agent: 'operator',
          channel: 'main',
          kind: 'control',
          control: {
            action: 'kill',
            status: 'confirmed',
            target: 'worker-a',
            targets: targetsArr,
            reason: '  manual single-member stop  ',
          },
          text: '[control:kill:confirmed] target=worker-a,worker-b (manual single-member stop)',
          mentions: ['worker-a', 'worker-b'],
        },
      ],
      totalPosts: 1,
      preservedDirtyWorktrees: ['/tmp/wt-dirty-1'],
    }

    assert.equal(isSwarmSnapshot(base), true)
    assert.equal(
      isSwarmSnapshot({
        ...base,
        posts: [{ ...base.posts[0]!, control: 'spoofed' as unknown as SwarmSnapshot['posts'][number]['control'] }],
      }),
      false,
    )

    // Mutate source array after passing to verify clone isolation
    const delta: SwarmSnapshot = {
      ...base,
      revision: 2,
      updatedAt: 2000,
      posts: [
        { seq: 1, agent: 'operator', channel: 'main', text: '[control:kill:confirmed] updated', mentions: [] },
        {
          seq: 2,
          agent: 'human',
          channel: 'main',
          control: { kind: 'terminate', state: 'requested', target: 'worker-c' } as unknown as SwarmSnapshot['posts'][number]['control'],
          text: '@coordinator [control:kill:requested] stop worker-c',
          mentions: ['coordinator', 'worker-c'],
        },
      ],
      totalPosts: 2,
      postsMode: 'delta',
      deltaBaseSeq: 1,
    }
    const merged = mergeSwarmSnapshotsStrict(base, delta)
    targetsArr.push('mutated-after')
    assert.equal(merged.ok, true)
    if (!merged.ok) return

    assert.deepEqual(merged.snapshot.posts[0]?.control, {
      action: 'kill',
      status: 'confirmed',
      target: 'worker-a',
      targets: ['worker-a', 'worker-b'],
      reason: 'manual single-member stop',
    })
    assert.equal(merged.snapshot.posts[0]?.kind, 'control')
    assert.deepEqual(merged.snapshot.posts[1]?.control, {
      action: 'kill',
      status: 'requested',
      target: 'worker-c',
    })

    const compacted = compactSwarmSnapshotToByteBudget(merged.snapshot, 4_096)
    assert.deepEqual(compacted.posts[0]?.control, {
      action: 'kill',
      status: 'confirmed',
      target: 'worker-a',
      targets: ['worker-a', 'worker-b'],
      reason: 'manual single-member stop',
    })

    // NIT-4: TypeBox OutboundContentBlock schema validates kind, control, and preservedDirtyWorktrees cleanly
    const wireBlock = {
      kind: 'swarm_snapshot' as const,
      blockId: 'agy-swarm-44444444-t0',
      snapshot: compacted,
    }
    assert.equal(Value.Check(OutboundContentBlock, wireBlock), true)
  })

  it('never truncates preservedDirtyWorktrees paths with ellipsis during compaction (shrinks posts first)', () => {
    const sharedPrefix = '/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/deeply/nested/project/subpath/with/long/shared/prefix/segment/'
    const wtA = `${sharedPrefix}wt-worker-alpha-unique-tail`
    const wtB = `${sharedPrefix}wt-worker-beta-unique-tail`
    assert.ok(wtA.length > 130 && wtB.length > 130)
    const snap: SwarmSnapshot = {
      swarmId: '55555555-5555-4555-8555-555555555555',
      title: 'Dirty Worktree Path Integrity',
      phase: 'completed',
      revision: 1,
      updatedAt: 2000,
      members: [{ name: 'coordinator', role: 'coordinator', status: 'waiting', stepCount: 1, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 4 }],
      posts: [1, 2, 3, 4].map((seq) => ({
        seq,
        agent: 'worker',
        channel: 'main',
        text: `post-${seq} ${'x'.repeat(3900)}`,
        mentions: [],
      })),
      totalPosts: 4,
      preservedDirtyWorktrees: [wtA, wtB],
    }
    const compacted = compactSwarmSnapshotToByteBudget(snap, 13_000)
    assert.deepEqual(compacted.preservedDirtyWorktrees, [wtA, wtB], 'dirty worktree paths MUST stay exact & untruncated')
    assert.equal(compacted.preservedDirtyWorktreesOmitted, undefined)
    const tiny = compactSwarmSnapshotToByteBudget(snap, 420)
    if (tiny.preservedDirtyWorktrees) {
      for (const p of tiny.preservedDirtyWorktrees) {
        assert.ok(p === wtA || p === wtB, 'retained dirty paths MUST remain complete identifiers without ellipsis')
      }
    }
    assert.equal(
      (tiny.preservedDirtyWorktrees?.length ?? 0) + (tiny.preservedDirtyWorktreesOmitted ?? 0),
      2,
      'omitted dirty worktree count MUST be tracked accurately under extreme budget',
    )

    // Repeated compaction at same and tighter budgets must accumulate preservedDirtyWorktreesOmitted
    const manyPaths = Array.from({ length: 32 }, (_, idx) => `${sharedPrefix}wt-many-${String(idx).padStart(2, '0')}`)
    const manySnap: SwarmSnapshot = { ...snap, posts: [], totalPosts: 0, preservedDirtyWorktrees: manyPaths }
    const pass1 = compactSwarmSnapshotToByteBudget(manySnap, 2_500)
    assert.equal((pass1.preservedDirtyWorktrees?.length ?? 0) + (pass1.preservedDirtyWorktreesOmitted ?? 0), 32)
    assert.ok((pass1.preservedDirtyWorktreesOmitted ?? 0) > 0)
    const pass1Again = compactSwarmSnapshotToByteBudget(pass1, 2_500)
    assert.equal((pass1Again.preservedDirtyWorktrees?.length ?? 0) + (pass1Again.preservedDirtyWorktreesOmitted ?? 0), 32)
    const pass2 = compactSwarmSnapshotToByteBudget(pass1, 1_000)
    assert.equal(
      (pass2.preservedDirtyWorktrees?.length ?? 0) + (pass2.preservedDirtyWorktreesOmitted ?? 0),
      32,
      'shrinking budget on already-compacted snapshot MUST accumulate prior preservedDirtyWorktreesOmitted',
    )

    // Compact -> merge empty delta -> compact again must preserve preservedDirtyWorktrees + omitted sum = 32
    const deltaMerged = mergeSwarmSnapshotsStrict(pass1, {
      ...pass1,
      revision: pass1.revision + 1,
      postsMode: 'delta',
      deltaBaseSeq: 0,
      posts: [],
      preservedDirtyWorktrees: undefined,
      preservedDirtyWorktreesOmitted: undefined,
    })
    assert.equal(deltaMerged.ok, true)
    assert.equal(
      (deltaMerged.snapshot!.preservedDirtyWorktrees?.length ?? 0) + (deltaMerged.snapshot!.preservedDirtyWorktreesOmitted ?? 0),
      32,
      'merging empty delta must inherit preservedDirtyWorktrees and preservedDirtyWorktreesOmitted together',
    )
    const afterDeltaCompact = compactSwarmSnapshotToByteBudget(deltaMerged.snapshot!, 1_000)
    assert.equal(
      (afterDeltaCompact.preservedDirtyWorktrees?.length ?? 0) + (afterDeltaCompact.preservedDirtyWorktreesOmitted ?? 0),
      32,
    )

    // Merging a compacted snapshot that omitted all dirty paths (paths=undefined, omitted=1) must NOT inherit stale prev paths
    const singleDirty: SwarmSnapshot = { ...snap, revision: 1, posts: [], totalPosts: 0, preservedDirtyWorktrees: [wtA] }
    const compactedZeroPaths = compactSwarmSnapshotToByteBudget({ ...singleDirty, revision: 2 }, 360)
    assert.equal(compactedZeroPaths.preservedDirtyWorktrees, undefined)
    assert.equal(compactedZeroPaths.preservedDirtyWorktreesOmitted, 1)
    const mergedZeroPaths = mergeSwarmSnapshotsStrict(singleDirty, compactedZeroPaths)
    assert.equal(mergedZeroPaths.ok, true)
    assert.equal(mergedZeroPaths.snapshot!.preservedDirtyWorktrees, undefined)
    assert.equal(mergedZeroPaths.snapshot!.preservedDirtyWorktreesOmitted, 1)

    // Full snapshot explicitly cleared -> compacted -> JSON round-tripped -> merged onto prev must stay cleared
    const clearedFull = compactSwarmSnapshotToByteBudget({ ...singleDirty, revision: 3, preservedDirtyWorktrees: [] }, 13_000)
    const clearedRoundTrip = JSON.parse(JSON.stringify(clearedFull)) as SwarmSnapshot
    const mergedCleared = mergeSwarmSnapshotsStrict(singleDirty, clearedRoundTrip)
    assert.equal(mergedCleared.ok, true)
    assert.equal(mergedCleared.snapshot!.preservedDirtyWorktrees, undefined)
    assert.equal(mergedCleared.snapshot!.preservedDirtyWorktreesOmitted, undefined)

    // Minimal fallback retains ALL 32 dirty worktree paths by shrinking members before dropping any path
    const manyMembersAndDirty: SwarmSnapshot = {
      ...snap,
      members: Array.from({ length: 32 }, (_, idx) => ({
        name: `worker-long-shared-identifier-prefix-segment-${String(idx + 1).padStart(2, '0')}`,
        role: 'worker' as const,
        status: 'killed' as const,
        stepCount: 5,
        unreadCount: 0,
        activity: `long-activity-description-${idx}`.repeat(3),
      })),
      channels: Array.from({ length: 8 }, (_, idx) => ({
        name: `channel-long-shared-identifier-prefix-${String(idx + 1).padStart(2, '0')}`,
        memberCount: 32,
        postCount: 0,
      })),
      posts: [],
      totalPosts: 0,
      preservedDirtyWorktrees: Array.from({ length: 32 }, (_, idx) => `${sharedPrefix}wt-keep-${String(idx).padStart(2, '0')}`),
    }
    const keptAllPaths = compactSwarmSnapshotToByteBudget(manyMembersAndDirty, 13_000)
    assert.equal(keptAllPaths.preservedDirtyWorktrees?.length, 32, 'must shrink members first so all 32 dirty paths fit intact')
    assert.equal(keptAllPaths.preservedDirtyWorktreesOmitted, undefined)
    for (const m of keptAllPaths.members) {
      assert.ok(!m.name.endsWith('…'), `minimal fallback must never truncate member.name (${m.name})`)
    }
    for (const c of keptAllPaths.channels) {
      assert.ok(!c.name.endsWith('…'), `minimal fallback must never truncate channel.name (${c.name})`)
    }

    // isSwarmSnapshot rejects corrupt post missing required agent/text/seq/mentions fields
    assert.equal(
      isSwarmSnapshot({ ...snap, posts: [{ seq: 1, text: '@worker hello', mentions: [] }] }),
      false,
      'isSwarmSnapshot must reject post missing agent',
    )

    // 2000 dirty worktree paths compact in O(log N) (< 1000ms) with exact retained + omitted sum
    const twoThousandPaths = Array.from({ length: 2000 }, (_, i) => `/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/wt-bulk-${String(i).padStart(4, '0')}`)
    const t0 = Date.now()
    const bulkCompacted = compactSwarmSnapshotToByteBudget({ ...snap, posts: [], totalPosts: 0, preservedDirtyWorktrees: twoThousandPaths }, 13_000)
    const elapsedMs = Date.now() - t0
    assert.ok(elapsedMs < 1_000, `expected O(log N) compaction < 1000ms, took ${elapsedMs}ms`)
    assert.equal((bulkCompacted.preservedDirtyWorktrees?.length ?? 0) + (bulkCompacted.preservedDirtyWorktreesOmitted ?? 0), 2000)
  })

  it('preserves lastPostSeq across 13KB compaction & serveLiveUnits when 32 long dirty worktree paths drop posts to []', () => {
    const longDirPrefix = `/var/lib/docker/volumes/oc-v5-data-u3/_data/workspace/${'nested-worktree-segment/'.repeat(16)}`
    const dirtyPaths = Array.from({ length: 32 }, (_, idx) => `${longDirPrefix}wt-${String(idx + 1).padStart(2, '0')}`)
    assert.ok(dirtyPaths[0]!.length > 420)
    const runningSnap: SwarmSnapshot = {
      swarmId: '71717171-7171-4717-8717-717171717171',
      title: 'Running Dirty-Path Compaction Continuity',
      phase: 'running',
      revision: 1,
      updatedAt: 1732980000000,
      members: [{ name: 'worker-1', role: 'worker', status: 'working', stepCount: 7, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 7 }],
      posts: Array.from({ length: 7 }, (_, i) => ({
        seq: i + 1,
        agent: 'worker-1',
        channel: 'main',
        text: `progress step #${i + 1}`,
        mentions: [],
      })),
      totalPosts: 7,
      preservedDirtyWorktrees: dirtyPaths,
    }

    const compacted = compactSwarmSnapshotToByteBudget(runningSnap, 13_000)
    assert.equal(compacted.posts.length, 0)
    assert.ok((compacted.preservedDirtyWorktrees?.length ?? 0) > 0)
    assert.ok((compacted.preservedDirtyWorktreesOmitted ?? 0) > 0)
    assert.equal((compacted.preservedDirtyWorktrees?.length ?? 0) + (compacted.preservedDirtyWorktreesOmitted ?? 0), 32)
    assert.equal(compacted.lastPostSeq, 7)
    assert.equal(isSwarmSnapshot(compacted), true)
    assert.equal(
      Value.Check(OutboundContentBlock, { kind: 'swarm_snapshot', blockId: 'blk-live', snapshot: compacted }),
      true,
    )

    // Verify end-to-end serveLiveUnits compaction preserves lastPostSeq=7 as well
    const reduced = reduceLiveFrames([
      {
        recordId: 'r-1',
        streamKey: 'dispatch:00000000-0000-4000-8000-000000000001:1',
        clientMessageId: 'cm-1',
        payload: {
          type: 'outbound.message',
          sessionKey: 'agent:main:webchat:dm:sess',
          frameSeq: 1,
          blocks: [{ kind: 'swarm_snapshot', blockId: 'agy-swarm-71717171', snapshot: runningSnap }],
        },
      },
    ])
    assert.equal(reduced.ok, true)
    if (!reduced.ok) return
    const page = serveLiveUnits(
      reduced.state,
      { streamClientMessageIds: ['cm-1'], openDispatch: true, hasTapeProjection: false, tapeProjectionVersion: 0 },
      { maxBytes: 13_000 },
    )
    const servedSnap = (page.units[0]?.inputJson as { snapshot?: SwarmSnapshot } | undefined)?.snapshot
    assert.ok(servedSnap, 'serveLiveUnits must return the compacted swarm snapshot unit')
    assert.equal(servedSnap.posts.length, 0)
    assert.equal(servedSnap.members.length, 1, 'serveLiveUnits must keep working member alongside max dirty paths')
    assert.equal(servedSnap.channels.length, 1, 'serveLiveUnits must keep main channel alongside max dirty paths')
    assert.equal(servedSnap.lastPostSeq, 7)
    assert.equal((servedSnap.preservedDirtyWorktrees?.length ?? 0) + (servedSnap.preservedDirtyWorktreesOmitted ?? 0), 32)

    // Empty delta at deltaBaseSeq=7 keeps lastPostSeq=7
    const emptyDelta = mergeSwarmSnapshotsStrict(servedSnap, {
      ...runningSnap,
      revision: 2,
      updatedAt: 1732980002000,
      postsMode: 'delta',
      deltaBaseSeq: 7,
      posts: [],
      totalPosts: 7,
      preservedDirtyWorktrees: undefined,
    })
    assert.equal(emptyDelta.ok, true)
    if (emptyDelta.ok) assert.equal(emptyDelta.snapshot.lastPostSeq, 7)

    // Next delta at deltaBaseSeq=7 with seq=8 merges cleanly and clears redundant lastPostSeq
    const mergedOk = mergeSwarmSnapshotsStrict(servedSnap, {
      ...runningSnap,
      revision: 2,
      updatedAt: 1732980005000,
      postsMode: 'delta',
      deltaBaseSeq: 7,
      posts: [{ seq: 8, agent: 'worker-1', channel: 'main', text: 'progress step #8', mentions: [] }],
      totalPosts: 8,
      preservedDirtyWorktrees: undefined,
    })
    assert.equal(mergedOk.ok, true, 'deltaBaseSeq=7 must merge onto compacted snapshot with lastPostSeq=7')
    if (mergedOk.ok) {
      assert.deepEqual(mergedOk.snapshot.posts.map((p) => p.seq), [8])
      assert.equal(mergedOk.snapshot.lastPostSeq, undefined)
    }

    // Gapped delta at deltaBaseSeq=8 must fail closed with missing_base
    assert.deepEqual(
      mergeSwarmSnapshotsStrict(servedSnap, {
        ...runningSnap,
        revision: 2,
        updatedAt: 1732980005000,
        postsMode: 'delta',
        deltaBaseSeq: 8,
        posts: [{ seq: 9, agent: 'worker-1', channel: 'main', text: 'gapped step #9', mentions: [] }],
        totalPosts: 9,
        preservedDirtyWorktrees: undefined,
      }),
      { ok: false, reason: 'missing_base' },
    )
  })

  it('rejects contradictory lastPostSeq (totalPosts=1, posts=[#1], lastPostSeq=9) in isSwarmSnapshot and mergeSwarmSnapshotsStrict', () => {
    const base: SwarmSnapshot = {
      swarmId: '72727272-7272-4727-8727-727272727272',
      title: 'LastPostSeq Consistency Guard',
      phase: 'running',
      revision: 1,
      updatedAt: 1732980000000,
      members: [{ name: 'worker-1', role: 'worker', status: 'working', stepCount: 1, unreadCount: 0 }],
      channels: [{ name: 'main', memberCount: 1, postCount: 1 }],
      posts: [{ seq: 1, agent: 'worker-1', channel: 'main', text: 'first post', mentions: [] }],
      totalPosts: 1,
    }
    const contradictory: SwarmSnapshot = { ...base, lastPostSeq: 9 }
    const belowPostSeq: SwarmSnapshot = {
      ...base,
      posts: [{ seq: 7, agent: 'worker-1', channel: 'main', text: 'seventh', mentions: [] }],
      totalPosts: 7,
      lastPostSeq: 5,
    }
    const validCompacted: SwarmSnapshot = { ...base, posts: [], totalPosts: 7, lastPostSeq: 7 }

    assert.equal(isSwarmSnapshot(validCompacted), true)
    assert.equal(isSwarmSnapshot(contradictory), false, 'lastPostSeq > totalPosts must be rejected')
    assert.equal(isSwarmSnapshot(belowPostSeq), false, 'lastPostSeq < max(posts.seq) must be rejected')
    assert.equal(isSwarmSnapshot({ ...base, lastPostSeq: -1 }), false)
    assert.equal(isSwarmSnapshot({ ...base, lastPostSeq: 1.5 }), false)

    // mergeSwarmSnapshotsStrict must ignore illegal out-of-bounds lastPostSeq=9 and reject deltaBaseSeq=9
    const gapped = mergeSwarmSnapshotsStrict(contradictory, {
      ...base,
      revision: 2,
      updatedAt: 1732980005000,
      postsMode: 'delta',
      deltaBaseSeq: 9,
      posts: [{ seq: 10, agent: 'worker-1', channel: 'main', text: 'skipped #2..#9', mentions: [] }],
      totalPosts: 10,
    })
    assert.deepEqual(gapped, { ok: false, reason: 'missing_base' })

    // Contiguous deltaBaseSeq=1 still merges cleanly onto the true retained post #1
    const contiguous = mergeSwarmSnapshotsStrict(contradictory, {
      ...base,
      revision: 2,
      updatedAt: 1732980005000,
      postsMode: 'delta',
      deltaBaseSeq: 1,
      posts: [{ seq: 2, agent: 'worker-1', channel: 'main', text: 'second post', mentions: [] }],
      totalPosts: 2,
    })
    assert.equal(contiguous.ok, true)
    if (contiguous.ok) assert.deepEqual(contiguous.snapshot.posts.map((p) => p.seq), [1, 2])
  })
})

describe('swarmIdempotency (OCV5-945)', () => {
  it('normalizes valid keys and rejects empty, overlong, non-string, or ASCII-control-char values', () => {
    assert.equal(normalizeSwarmIdempotencyKey('  steer-req-001  '), 'steer-req-001')
    assert.equal(normalizeSwarmIdempotencyKey('k'.repeat(256)), 'k'.repeat(256))
    assert.equal(normalizeSwarmIdempotencyKey('k'.repeat(257)), undefined)
    assert.equal(normalizeSwarmIdempotencyKey('   '), undefined)
    assert.equal(normalizeSwarmIdempotencyKey('bad\nkey'), undefined)
    assert.equal(normalizeSwarmIdempotencyKey('bad\x7fkey'), undefined)
    assert.equal(normalizeSwarmIdempotencyKey(123), undefined)
  })

  it('extracts Idempotency-Key with header precedence and falls back across body aliases', () => {
    assert.equal(
      extractSwarmSteerIdempotencyKey(
        { idempotencyKey: 'body-key' },
        { 'idempotency-key': '  hdr-key  ' },
      ),
      'hdr-key',
    )
    assert.equal(
      extractSwarmSteerIdempotencyKey({}, { 'idempotency-key': ['first-hdr', 'second-hdr'] }),
      'first-hdr',
    )
    assert.equal(
      extractSwarmSteerIdempotencyKey(
        { idempotency_key: 'snake-key' },
        { 'idempotency-key': 'invalid\r\nheader' },
      ),
      'snake-key',
    )
    assert.equal(extractSwarmSteerIdempotencyKey({ requestId: 'req-camel' }), 'req-camel')
    assert.equal(extractSwarmSteerIdempotencyKey({ request_id: 'req-snake' }), 'req-snake')
    assert.equal(extractSwarmSteerIdempotencyKey({}), undefined)
  })
})

describe('OCV5-1113: Roundtable boardMode, snapshot merge, and byte-budget compaction', () => {
  const makeRoundtableSnapshot = (overrides: Partial<SwarmSnapshot> = {}): SwarmSnapshot => ({
    swarmId: 'rt-88888888-8888-4888-8888-888888888888',
    title: '去中心化圆桌方案评审',
    phase: 'running',
    revision: 1,
    updatedAt: 1_765_000_000_000,
    startedAt: 1_765_000_000_000,
    boardMode: 'roundtable',
    roundtable: {
      roundtableId: 'rt-88888888',
      stage: 'opening',
      round: 1,
      cycle: 1,
      roundsPerCycle: 3,
      maxCycles: 3,
      blindOpeningRevealed: false,
      judgeModel: 'antigravity-gemini-4-carbon',
      totalCostUsd: 0.08,
      whiteboard: {
        topic: '去中心化圆桌方案评审',
        updatedAt: 1_765_000_000_000,
        updatedByRound: 1,
        consensus: ['首轮采用独立盲投避免锚定效应', '每三轮由独立裁判做收敛评估'],
        conflicts: [
          {
            id: 'conf-1',
            topic: '是否允许单贴超过 4000 字',
            positions: [
              { member: 'architect', stance: '保留完整深度论述不强截' },
              { member: 'critic', stance: '超预算时优先裁旧轮次保留白板' },
            ],
            status: 'open',
          },
        ],
        decisionsNeeded: ['确认默认周期上限为 3 周期'],
        nextFocus: ['验证跨引擎只读委派与中断恢复'],
        summary: '首轮盲投收集三方独立架构意见，重点讨论长文保真与白板收敛策略。',
      },
    },
    members: [
      {
        name: 'architect',
        displayName: '方案架构师',
        agentId: 'coding-assistant',
        family: 'google',
        stance: '方案架构视角',
        costUsd: 0.03,
        role: 'worker',
        status: 'waiting',
        model: 'antigravity-gemini-4-neon',
        stepCount: 1,
        unreadCount: 0,
      },
      {
        name: 'critic',
        displayName: '风险审查官',
        family: 'openai',
        stance: '批判与风险审查视角',
        costUsd: 0.05,
        role: 'worker',
        status: 'waiting',
        model: 'gpt-6.2-astra',
        stepCount: 1,
        unreadCount: 0,
      },
    ],
    channels: [{ name: 'roundtable', memberCount: 2, postCount: 2 }],
    posts: [
      {
        seq: 1,
        agent: 'architect',
        text: '盲投观点 A',
        mentions: [],
        round: 1,
        cycle: 1,
        tag: 'position',
        blindHidden: true,
      },
      {
        seq: 2,
        agent: 'critic',
        text: '盲投观点 B',
        mentions: [],
        round: 1,
        cycle: 1,
        tag: 'challenge',
        blindHidden: true,
      },
    ],
    totalPosts: 2,
    ...overrides,
  })

  it('validates boardMode/roundtable/post fields in isSwarmSnapshot and preserves post fields in normalizeSwarmBoardPost', () => {
    const snap = makeRoundtableSnapshot()
    assert.equal(isSwarmSnapshot(snap), true)
    assert.equal(Value.Check(OutboundContentBlock, { kind: 'swarm_snapshot', blockId: 'rt-1', snapshot: snap }), true)

    assert.equal(isSwarmSnapshot({ ...snap, boardMode: 'council' }), false)
    assert.equal(isSwarmSnapshot({ ...snap, roundtable: { roundtableId: '', stage: 'opening' } }), false)
    assert.equal(isSwarmSnapshot({ ...snap, roundtable: { roundtableId: 'rt-1', stage: 'invalid_stage' } }), false)
    assert.equal(
      isSwarmSnapshot({ ...snap, posts: [{ ...snap.posts[0]!, tag: 'invalid_tag' as unknown as 'position' }] }),
      false,
    )
    assert.equal(
      isSwarmSnapshot({ ...snap, posts: [{ ...snap.posts[0]!, blindHidden: 'yes' as unknown as boolean }] }),
      false,
    )

    const norm = normalizeSwarmBoardPost({
      seq: 1,
      agent: 'architect',
      text: '已亮牌',
      mentions: [],
      round: 0,
      cycle: 1,
      tag: 'synthesis',
      blindHidden: false,
    })
    assert.equal(norm.round, 0)
    assert.equal(norm.cycle, 1)
    assert.equal(norm.tag, 'synthesis')
    assert.equal(norm.blindHidden, false)
  })

  it('preserves boardMode, roundtable, and blind-opening reveal across mergeSwarmSnapshotsStrict', () => {
    const opening = makeRoundtableSnapshot()
    const revealDelta: SwarmSnapshot = {
      ...opening,
      revision: 2,
      updatedAt: opening.updatedAt + 1000,
      postsMode: 'delta',
      deltaBaseSeq: 2,
      roundtable: undefined,
      boardMode: undefined,
      posts: [
        { seq: 1, agent: 'architect', text: '盲投观点 A', mentions: [], blindHidden: false },
        { seq: 2, agent: 'critic', text: '盲投观点 B', mentions: [], blindHidden: false },
        { seq: 3, agent: 'architect', text: '第 2 轮交锋回应', mentions: ['critic'], round: 2, cycle: 1, tag: 'support' },
      ],
      totalPosts: 3,
    }

    const merged = mergeSwarmSnapshotsStrict(opening, revealDelta)
    assert.equal(merged.ok, true)
    if (!merged.ok) return
    assert.equal(merged.snapshot.boardMode, 'roundtable')
    assert.deepEqual(merged.snapshot.roundtable, opening.roundtable)
    assert.equal(merged.snapshot.posts[0]?.blindHidden, false)
    assert.equal(merged.snapshot.posts[0]?.round, 1)
    assert.equal(merged.snapshot.posts[0]?.tag, 'position')
    assert.equal(merged.snapshot.posts[2]?.round, 2)
    assert.equal(merged.snapshot.posts[2]?.tag, 'support')
  })

  it('keeps long roundtable posts untruncated and drops older posts before touching whiteboard under byte budget', () => {
    // 6 posts x 3,000 ASCII chars each (~18KB total) + whiteboard (~1KB)
    const longPosts = Array.from({ length: 6 }, (_, i) => ({
      seq: i + 1,
      agent: i % 2 === 0 ? 'architect' : 'critic',
      text: `Round ${i + 1} full argument: ${'A'.repeat(2900)} [END-${i + 1}]`,
      mentions: [],
      round: i + 1,
      cycle: Math.floor(i / 3) + 1,
      tag: (i % 2 === 0 ? 'position' : 'challenge') as 'position' | 'challenge',
      blindHidden: false,
    }))
    const fullSnap = makeRoundtableSnapshot({
      revision: 6,
      posts: longPosts,
      totalPosts: 6,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        stage: 'cross_exam',
        round: 6,
        cycle: 2,
        blindOpeningRevealed: true,
      },
    })

    // Large enough budget keeps all 6 long (>2900 chars) posts completely untouched
    const generous = compactSwarmSnapshotToByteBudget(fullSnap, 64_000)
    assert.equal(generous.boardMode, 'roundtable')
    assert.deepEqual(generous.roundtable, fullSnap.roundtable)
    assert.equal(generous.posts.length, 6)
    assert.equal(generous.posts[0]?.text, longPosts[0]?.text)

    // 13KB budget: drops oldest posts first, keeps latest posts 100% untruncated + full roundtable whiteboard
    const compacted = compactSwarmSnapshotToByteBudget(fullSnap, 13_000)
    const compactedBytes = Buffer.byteLength(
      JSON.stringify({ swarmId: compacted.swarmId, title: compacted.title, phase: compacted.phase, snapshot: compacted }),
      'utf8',
    )
    assert.ok(compactedBytes <= 13_000, `expected <= 13000B, got ${compactedBytes}B`)
    assert.equal(compacted.boardMode, 'roundtable')
    assert.deepEqual(compacted.roundtable, fullSnap.roundtable)
    assert.ok(compacted.posts.length >= 2 && compacted.posts.length < 6, `expected partial suffix, got ${compacted.posts.length}`)
    assert.equal(compacted.truncatedPosts, 6 - compacted.posts.length)
    for (const kept of compacted.posts) {
      const original = longPosts.find((p) => p.seq === kept.seq)!
      assert.equal(kept.text, original.text, `kept roundtable post #${kept.seq} must remain untruncated`)
    }
    assert.equal(isSwarmSnapshot(compacted), true)
    assert.equal(Value.Check(OutboundContentBlock, { kind: 'swarm_snapshot', blockId: 'rt-6', snapshot: compacted }), true)

    // Extreme tiny budget (minimal fallback): MUST still preserve boardMode and valid roundtable meta
    const tiny = compactSwarmSnapshotToByteBudget(fullSnap, 650)
    assert.equal(tiny.boardMode, 'roundtable')
    assert.ok(tiny.roundtable, 'roundtable metadata must never be dropped in minimal fallback')
    assert.equal(tiny.roundtable.roundtableId, 'rt-88888888')
    assert.equal(tiny.roundtable.stage, 'cross_exam')
    assert.equal(tiny.lastPostSeq, 6)
    assert.equal(isSwarmSnapshot(tiny), true)
    assert.equal(Value.Check(OutboundContentBlock, { kind: 'swarm_snapshot', blockId: 'rt-tiny', snapshot: tiny }), true)

    // End-to-end liveUnits reduction + serveLiveUnits compaction preserves boardMode & roundtable
    const reduced = reduceLiveFrames([
      {
        recordId: 'r-rt-1',
        streamKey: 'dispatch:00000000-0000-4000-8000-000000000002:1',
        clientMessageId: 'cm-rt-live',
        payload: {
          type: 'outbound.message',
          sessionKey: 'agent:main:webchat:dm:sess-rt',
          frameSeq: 1,
          blocks: [{ kind: 'swarm_snapshot', blockId: 'rt-88888888', snapshot: fullSnap }],
        },
      },
    ])
    assert.equal(reduced.ok, true)
    if (!reduced.ok) return
    const page = serveLiveUnits(
      reduced.state,
      { streamClientMessageIds: ['cm-rt-live'], openDispatch: true, hasTapeProjection: false, tapeProjectionVersion: 0 },
      { maxBytes: 13_000 },
    )
    const servedSnap = (page.units[0]?.inputJson as { snapshot?: SwarmSnapshot } | undefined)?.snapshot
    assert.ok(servedSnap)
    assert.equal(servedSnap.boardMode, 'roundtable')
    assert.equal(servedSnap.roundtable?.roundtableId, 'rt-88888888')
    assert.ok(servedSnap.roundtable?.whiteboard?.consensus.length)
  })

  it('uses progressive tiered summarization instead of degrading to posts:[] when 8.8KB metadata + 7 >4KB posts exceed 13KB', () => {
    // Reproduces P0 #1: 4 seats + rich briefing + whiteboard (~8.8KB) and 7 posts >4KB UTF-8 each
    const bigMembers = Array.from({ length: 4 }, (_, i) => ({
      name: `seat-${i + 1}`,
      displayName: `专家席位${i + 1}`,
      agentId: `expert-${i + 1}`,
      family: 'Gemini 4 Neon',
      stance: `深度分析架构扩展性、故障隔离边界与工程落地成本的综合立场说明-${i + 1}：` + '详'.repeat(180),
      selectionReason: `针对本议题的匹配理由说明-${i + 1}：` + '选'.repeat(180),
      effort: 'high',
      role: 'worker' as const,
      status: 'waiting' as const,
      model: 'antigravity-gemini-4-neon',
      stepCount: 2,
      unreadCount: 0,
      costUsd: 0.04,
      inputTokens: 3200,
      outputTokens: 1400,
    }))
    const heavyPosts = Array.from({ length: 7 }, (_, i) => ({
      seq: i + 1,
      agent: i === 0 ? 'chair-planner' : i === 6 ? 'carbon-judge' : `seat-${((i - 1) % 4) + 1}`,
      channel: 'roundtable',
      text: `第 ${i + 1} 条长发言正文：\n\`\`\`ts\nconst round = ${i + 1}\n\`\`\`\n` + '论据与工程权衡细节内容。'.repeat(140),
      mentions: [],
      round: i === 0 ? 0 : i <= 4 ? 1 : 2,
      cycle: 1,
      tag: (i === 0 ? 'briefing' : i === 6 ? 'judge' : 'position') as 'briefing' | 'judge' | 'position',
      blindHidden: false,
    }))
    const heavySnap = makeRoundtableSnapshot({
      swarmId: 'rt_4c48095bf527',
      title: '多模型圆桌架构评审：高并发存储与治理体系选型',
      phase: 'completed',
      revision: 12,
      members: bigMembers,
      posts: heavyPosts,
      totalPosts: 7,
      lastPostSeq: 7,
      roundtable: {
        ...makeRoundtableSnapshot().roundtable!,
        roundtableId: 'rt_4c48095bf527',
        stage: 'concluded',
        round: 2,
        cycle: 1,
        blindOpeningRevealed: true,
        planningBriefing: '共享摸排简报背景与事实核查：' + '背景材料与关键指标分析。'.repeat(120),
        planningRationale: '四席互补分工说明：' + '视角覆盖说明。'.repeat(40),
        lastVerdict: 'CONVERGED',
        lastJudgeReason: '各方已在核心分歧上完成收敛并输出可执行决议。',
        resolutionPath: 'roundtable/resolution-rt_4c48095bf527.md',
        transcriptPath: 'roundtable/transcript-rt_4c48095bf527.md',
        resolutionTitle: '存储与治理体系最终决议',
        resolutionSummary: '最终决议摘要：' + '分阶段落地双写与灰度切换。'.repeat(60),
        whiteboard: {
          topic: '高并发存储与治理体系选型',
          updatedAt: 1_765_000_005_000,
          updatedByRound: 2,
          consensus: Array.from({ length: 6 }, (_, idx) => `共识条款 ${idx + 1}：` + '核心架构约定细节。'.repeat(10)),
          conflicts: [
            {
              id: 'c-heavy-1',
              topic: '首期是否引入跨区多活写入',
              status: 'resolved',
              positions: [
                { member: '专家席位1', stance: '主张同城双活 + 异步灾备，控制写放大。' },
                { member: '专家席位2', stance: '主张先主备 + 幂等账本，二期演进多活。' },
              ],
            },
          ],
          decisionsNeeded: [],
          nextFocus: [],
          summary: '已收敛并形成决议：' + '关键实施里程碑说明。'.repeat(20),
        },
      },
    })

    // Confirm baseline metadata alone is heavy (~8KB+) and each post > 4KB UTF-8
    const metaOnlyBytes = Buffer.byteLength(
      JSON.stringify({
        swarmId: heavySnap.swarmId,
        title: heavySnap.title,
        phase: heavySnap.phase,
        snapshot: { ...heavySnap, posts: [] },
      }),
      'utf8',
    )
    assert.ok(metaOnlyBytes > 7_500, `expected heavy metadata > 7.5KB, got ${metaOnlyBytes}B`)
    for (const p of heavyPosts) {
      assert.ok(Buffer.byteLength(p.text, 'utf8') > 4_000, `expected post #${p.seq} > 4KB`)
    }

    // Under 13KB budget: MUST NOT degrade to posts: [], MUST keep summarized posts + paths!
    const compacted13k = compactSwarmSnapshotToByteBudget(heavySnap, 13_000)
    const compacted13kBytes = Buffer.byteLength(
      JSON.stringify({
        swarmId: compacted13k.swarmId,
        title: compacted13k.title,
        phase: compacted13k.phase,
        snapshot: compacted13k,
      }),
      'utf8',
    )
    assert.ok(compacted13kBytes <= 13_000, `expected <= 13000B, got ${compacted13kBytes}B`)
    assert.ok(compacted13k.posts.length > 0, 'must never degrade to posts: [] under 13KB')
    assert.equal(compacted13k.posts.length, 7, 'all 7 posts should be retained via tiered summarization')
    assert.equal(compacted13k.totalPosts, 7)
    assert.equal(compacted13k.truncatedPosts, undefined)
    assert.ok(
      compacted13k.posts.some((p) => p.text.includes('…（已摘要，完整内容见圆桌纪要）')),
      'summarized posts should carry the roundtable summary suffix',
    )
    assert.equal(compacted13k.roundtable?.transcriptPath, 'roundtable/transcript-rt_4c48095bf527.md')
    assert.equal(compacted13k.roundtable?.resolutionPath, 'roundtable/resolution-rt_4c48095bf527.md')
    assert.equal(compacted13k.roundtable?.stage, 'concluded')
    assert.equal(isSwarmSnapshot(compacted13k), true)
    assert.equal(
      Value.Check(OutboundContentBlock, { kind: 'swarm_snapshot', blockId: 'rt-heavy-13k', snapshot: compacted13k }),
      true,
    )

    // Under tight 5KB budget: still preserves posts across rounds with accurate truncatedPosts + paths!
    const compacted5k = compactSwarmSnapshotToByteBudget(heavySnap, 5_000)
    const compacted5kBytes = Buffer.byteLength(
      JSON.stringify({
        swarmId: compacted5k.swarmId,
        title: compacted5k.title,
        phase: compacted5k.phase,
        snapshot: compacted5k,
      }),
      'utf8',
    )
    assert.ok(compacted5kBytes <= 5_000, `expected <= 5000B, got ${compacted5kBytes}B`)
    assert.ok(compacted5k.posts.length >= 2, `expected >= 2 posts even under 5KB, got ${compacted5k.posts.length}`)
    assert.equal(
      compacted5k.truncatedPosts,
      compacted5k.posts.length < 7 ? 7 - compacted5k.posts.length : undefined,
    )
    assert.equal(compacted5k.roundtable?.transcriptPath, 'roundtable/transcript-rt_4c48095bf527.md')
    assert.equal(compacted5k.roundtable?.resolutionPath, 'roundtable/resolution-rt_4c48095bf527.md')
    assert.equal(isSwarmSnapshot(compacted5k), true)

    // Under 64KB budget (new durable default for roundtable): keeps ALL 7 >4KB posts 100% untruncated!
    const compacted64k = compactSwarmSnapshotToByteBudget(heavySnap, 64_000)
    assert.equal(compacted64k.posts.length, 7)
    assert.equal(compacted64k.truncatedPosts, undefined)
    for (let i = 0; i < heavyPosts.length; i += 1) {
      assert.equal(compacted64k.posts[i]!.text, heavyPosts[i]!.text)
    }
  })
})
