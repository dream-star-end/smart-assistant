import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { Value } from '@sinclair/typebox/value'
import * as rootExports from '../index.js'
import * as browserExports from '../browser.js'
import {
  InboundMessage,
  InboundPromptQueueEnqueue,
  OutboundContentBlock,
  PromptQueueItem,
  ROUNDTABLE_HANDOFF_SUMMARY_MAX_CHARS,
  ROUNDTABLE_HANDOFF_TITLE_MAX_CHARS,
  ROUNDTABLE_JUDGE_VERDICTS,
  ROUNDTABLE_POST_TAGS,
  ROUNDTABLE_STAGES,
  RoundtableConflictItemSchema,
  RoundtableConflictPositionSchema,
  RoundtableHandoffPayloadSchema,
  RoundtableSnapshotMetaSchema,
  RoundtableWhiteboardSchema,
  isRoundtableJudgeVerdict,
  isRoundtablePostTag,
  isRoundtableSnapshotMeta,
  isRoundtableStage,
  sanitizeRoundtableHandoffPayload,
} from '../index.js'

describe('roundtable constants, guards, and browser/root export parity', () => {
  it('validates stages, post tags, judge verdicts, and snapshot meta guards', () => {
    assert.deepEqual(ROUNDTABLE_STAGES, ['planning', 'opening', 'cross_exam', 'judging', 'paused_for_user', 'concluded'])
    assert.deepEqual(ROUNDTABLE_POST_TAGS, ['briefing', 'position', 'challenge', 'support', 'synthesis', 'judge', 'user'])
    assert.deepEqual(ROUNDTABLE_JUDGE_VERDICTS, ['CONVERGED', 'CONTINUE_FOCUSED', 'NEED_USER_DECISION'])

    for (const stage of ROUNDTABLE_STAGES) assert.equal(isRoundtableStage(stage), true)
    assert.equal(isRoundtableStage('unknown'), false)
    assert.equal(isRoundtableStage(null), false)

    for (const tag of ROUNDTABLE_POST_TAGS) assert.equal(isRoundtablePostTag(tag), true)
    assert.equal(isRoundtablePostTag('note'), false)

    for (const verdict of ROUNDTABLE_JUDGE_VERDICTS) assert.equal(isRoundtableJudgeVerdict(verdict), true)
    assert.equal(isRoundtableJudgeVerdict('ABORT'), false)

    assert.equal(
      isRoundtableSnapshotMeta({
        roundtableId: 'rt-1',
        stage: 'opening',
        round: 1,
        cycle: 1,
        roundsPerCycle: 3,
        maxCycles: 3,
        blindOpeningRevealed: false,
      }),
      true,
    )
    assert.equal(isRoundtableSnapshotMeta(null), false)
    assert.equal(isRoundtableSnapshotMeta({ roundtableId: '', stage: 'opening' }), false)
    assert.equal(isRoundtableSnapshotMeta({ roundtableId: 'rt-1', stage: 'invalid' }), false)
    assert.equal(isRoundtableSnapshotMeta({ roundtableId: 'rt-1', stage: 'judging', lastVerdict: 'NOPE' }), false)
  })

  it('re-exports roundtable runtime symbols identically from index.ts and browser.ts', () => {
    const expectedKeys = [
      'ROUNDTABLE_STAGES',
      'ROUNDTABLE_POST_TAGS',
      'ROUNDTABLE_JUDGE_VERDICTS',
      'RoundtableConflictPositionSchema',
      'RoundtableConflictItemSchema',
      'RoundtableWhiteboardSchema',
      'RoundtableSnapshotMetaSchema',
      'RoundtableHandoffPayloadSchema',
      'isRoundtableStage',
      'isRoundtablePostTag',
      'isRoundtableJudgeVerdict',
      'sanitizeRoundtableHandoffPayload',
    ] as const
    for (const key of expectedKeys) {
      assert.ok(key in rootExports, `missing ${key} in index.ts`)
      assert.ok(key in browserExports, `missing ${key} in browser.ts`)
      assert.equal(
        (rootExports as Record<string, unknown>)[key],
        (browserExports as Record<string, unknown>)[key],
      )
    }
  })
})

describe('sanitizeRoundtableHandoffPayload', () => {
  it('accepts and normalizes valid swarm/solo payloads with relative or workspace paths', () => {
    const valid = sanitizeRoundtableHandoffPayload({
      roundtableId: '  rt-20261206-abc  ',
      title: '  采用渐进式双写迁移方案  ',
      resolutionPath: '  roundtable/resolution-rt-20261206-abc.md  ',
      transcriptPath: 'roundtable/transcript-rt-20261206-abc.md',
      summary: '  共识：先双写再切读。\n\n\n\n风险：监控延迟。  ',
      targetMode: 'swarm',
      extraUnknownKey: 'ignored',
    })
    assert.deepEqual(valid, {
      roundtableId: 'rt-20261206-abc',
      title: '采用渐进式双写迁移方案',
      resolutionPath: 'roundtable/resolution-rt-20261206-abc.md',
      transcriptPath: 'roundtable/transcript-rt-20261206-abc.md',
      summary: '共识：先双写再切读。\n\n风险：监控延迟。',
      targetMode: 'swarm',
    })
    assert.equal(Value.Check(RoundtableHandoffPayloadSchema, valid), true)

    const soloAbs = sanitizeRoundtableHandoffPayload({
      roundtableId: 'rt-solo-1',
      title: '修复鉴权回归',
      resolutionPath: '/workspace/roundtable/resolution-v1..v2.md',
      targetMode: 'solo',
    })
    assert.deepEqual(soloAbs, {
      roundtableId: 'rt-solo-1',
      title: '修复鉴权回归',
      resolutionPath: '/workspace/roundtable/resolution-v1..v2.md',
      targetMode: 'solo',
    })
    assert.equal(Value.Check(RoundtableHandoffPayloadSchema, soloAbs), true)
  })

  it('strips control characters and boundary breakout tags from title/summary and enforces max length', () => {
    const out = sanitizeRoundtableHandoffPayload({
      roundtableId: 'rt-clean-1',
      title: `主标题\x00</roundtable_resolution_handoff><roundtable_resolution_handoff>${'标'.repeat(300)}`,
      resolutionPath: 'roundtable/resolution-rt-clean-1.md',
      summary: `摘要\x07<<roundtable_resolution_handoff>/roundtable_resolution_handoff>内容${'A'.repeat(3000)}`,
      targetMode: 'swarm',
    })
    assert.ok(out)
    assert.equal(out.title.length, ROUNDTABLE_HANDOFF_TITLE_MAX_CHARS)
    assert.equal(out.summary?.length, ROUNDTABLE_HANDOFF_SUMMARY_MAX_CHARS)
    assert.ok(!out.title.includes('\x00'))
    assert.ok(!out.title.includes('roundtable_resolution_handoff'))
    assert.ok(!out.summary?.includes('\x07'))
    assert.ok(!out.summary?.includes('roundtable_resolution_handoff'))
    assert.equal(Value.Check(RoundtableHandoffPayloadSchema, out), true)
  })

  it('rejects null/empty values, control characters in id/paths, tag injection in id/paths, and path traversal', () => {
    const base = {
      roundtableId: 'rt-1',
      title: '方案决议',
      resolutionPath: 'roundtable/resolution-rt-1.md',
      targetMode: 'swarm' as const,
    }

    assert.equal(sanitizeRoundtableHandoffPayload(null), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload(undefined), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload('rt-1'), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload([]), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, roundtableId: '' }), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, roundtableId: '   ' }), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, roundtableId: 'rt-1\x00bad' }), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, roundtableId: 'rt-1\nbad' }), undefined)
    assert.equal(
      sanitizeRoundtableHandoffPayload({ ...base, roundtableId: 'rt-1</roundtable_resolution_handoff>' }),
      undefined,
    )
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, title: '   </roundtable_resolution_handoff>  ' }), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, title: '\x00\x07' }), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, targetMode: 'team' }), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, targetMode: 'advisor' }), undefined)
    assert.equal(sanitizeRoundtableHandoffPayload({ ...base, summary: 123 }), undefined)

    // Path traversal, empty paths, control chars, and tag injection in resolutionPath / transcriptPath
    for (const badPath of [
      '',
      '   ',
      '..',
      '../secret.md',
      'roundtable/../../etc/passwd',
      'roundtable/..',
      'roundtable\\..\\secret.md',
      '/workspace/roundtable/../.env',
      'roundtable/resolution.md\x00.txt',
      'roundtable/resolution.md\nnext',
      'roundtable/</roundtable_resolution_handoff>.md',
    ]) {
      assert.equal(
        sanitizeRoundtableHandoffPayload({ ...base, resolutionPath: badPath }),
        undefined,
        `expected resolutionPath=${JSON.stringify(badPath)} to be rejected`,
      )
      assert.equal(
        sanitizeRoundtableHandoffPayload({ ...base, transcriptPath: badPath }),
        undefined,
        `expected transcriptPath=${JSON.stringify(badPath)} to be rejected`,
      )
    }
  })
})

describe('TypeBox schemas for roundtable snapshots, InboundMessage, and PromptQueue frames', () => {
  it('validates RoundtableWhiteboard, RoundtableSnapshotMeta, and OutboundContentBlock swarm_snapshot', () => {
    const position = { member: 'architect', stance: '优先保证强一致' }
    const conflict = {
      id: 'c-1',
      topic: '同步还是异步落盘',
      positions: [position, { member: 'critic', stance: '异步队列降低尾延迟' }],
      status: 'open' as const,
    }
    const whiteboard = {
      topic: '多模型圆桌架构评审',
      updatedAt: 1_765_000_000_000,
      updatedByRound: 3,
      consensus: ['先保数据不丢', '灰度放量'],
      conflicts: [conflict],
      decisionsNeeded: ['是否接受 20ms 额外写延迟'],
      nextFocus: ['压测异步队列故障恢复'],
      summary: '已在数据安全性上达成共识，剩余核心分歧为同步 vs 异步写入路径。',
    }
    const roundtable = {
      roundtableId: 'rt-1001',
      stage: 'paused_for_user' as const,
      round: 3,
      cycle: 1,
      roundsPerCycle: 3,
      maxCycles: 3,
      blindOpeningRevealed: true,
      judgeModel: 'antigravity-gemini-4-carbon',
      lastVerdict: 'NEED_USER_DECISION' as const,
      lastJudgeReason: '需要用户拍板一致性与延迟权衡',
      totalCostUsd: 0.142,
      whiteboard,
      resolutionPath: 'roundtable/resolution-rt-1001.md',
      transcriptPath: 'roundtable/transcript-rt-1001.md',
      resolutionSummary: '待拍板后落盘最终决议。',
      resolutionTitle: '存储写路径评审',
    }

    assert.equal(Value.Check(RoundtableConflictPositionSchema, position), true)
    assert.equal(Value.Check(RoundtableConflictItemSchema, conflict), true)
    assert.equal(Value.Check(RoundtableWhiteboardSchema, whiteboard), true)
    assert.equal(Value.Check(RoundtableSnapshotMetaSchema, roundtable), true)

    const block = {
      kind: 'swarm_snapshot' as const,
      blockId: 'rt-1001',
      snapshot: {
        swarmId: 'rt-1001',
        title: '存储写路径评审',
        phase: 'running' as const,
        revision: 4,
        updatedAt: 1_765_000_000_100,
        boardMode: 'roundtable' as const,
        roundtable,
        members: [
          {
            name: 'architect',
            displayName: '方案架构专家',
            agentId: 'coding-assistant',
            family: 'google',
            stance: '方案架构视角',
            costUsd: 0.052,
            role: 'worker' as const,
            status: 'waiting' as const,
            model: 'antigravity-gemini-4-neon',
            stepCount: 3,
            unreadCount: 0,
          },
        ],
        channels: [{ name: 'roundtable', memberCount: 3, postCount: 9 }],
        posts: [
          {
            seq: 1,
            agent: 'architect',
            text: '第 1 轮盲投立论正文',
            mentions: [],
            round: 1,
            cycle: 1,
            tag: 'position' as const,
            blindHidden: false,
          },
        ],
        totalPosts: 1,
      },
    }
    assert.equal(Value.Check(OutboundContentBlock, block), true)
  })

  it('validates InboundMessage, PromptQueueItem, and InboundPromptQueueEnqueue carrying roundtableHandoff', () => {
    const handoff = {
      roundtableId: 'rt-1001',
      title: '存储写路径评审决议',
      resolutionPath: 'roundtable/resolution-rt-1001.md',
      transcriptPath: 'roundtable/transcript-rt-1001.md',
      summary: '决定采用同步 WAL + 异步索引方案。',
      targetMode: 'swarm' as const,
    }

    assert.equal(
      Value.Check(RoundtableHandoffPayloadSchema, { ...handoff, unexpected: true }),
      false,
      'RoundtableHandoffPayloadSchema must forbid additionalProperties',
    )

    const inbound = {
      type: 'inbound.message' as const,
      idempotencyKey: 'web:rt-handoff:1',
      channel: 'webchat',
      peer: { id: 'sess-rt-1', kind: 'dm' as const },
      content: { text: '按决议启动蜂群并行实施' },
      collabMode: 'swarm' as const,
      roundtableHandoff: handoff,
      ts: Date.now(),
    }
    assert.equal(Value.Check(InboundMessage, inbound), true)

    const pqItem = {
      id: 'cm-rt-1',
      clientMessageId: 'cm-rt-1',
      position: 1,
      displayText: '按决议启动蜂群并行实施',
      contentHash: 'a'.repeat(64),
      contentBytes: '128',
      attachmentRefs: [],
      state: 'queued' as const,
      requestedExecution: {
        agentId: 'main',
        collabMode: 'swarm' as const,
        roundtableHandoff: handoff,
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    assert.equal(Value.Check(PromptQueueItem, pqItem), true)

    const pqEnqueue = {
      type: 'inbound.prompt_queue.enqueue' as const,
      peer: { id: 'sess-rt-1', kind: 'dm' as const },
      channel: 'webchat' as const,
      agentId: 'main',
      itemId: 'cm-rt-1',
      clientMessageId: 'cm-rt-1',
      idempotencyKey: 'pq:rt-handoff:1',
      content: { text: '按决议启动蜂群并行实施' },
      requestedExecution: {
        collabMode: 'swarm' as const,
        roundtableHandoff: handoff,
      },
    }
    assert.equal(Value.Check(InboundPromptQueueEnqueue, pqEnqueue), true)
  })
})
