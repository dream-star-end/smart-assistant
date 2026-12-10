import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { SlotYieldCoordinator } from '@openclaude/protocol/collaboration'
import { SingleTrackStreamDeduper } from '../../remotePool/remoteAdapterHelpers.js'
import { RoundtableSession, type RoundtableMember } from '../../roundtable/index.js'
import {
  InMemoryArtifactBlobStore,
  UniversalEngineStateCapsuleStore,
  computeCapsuleDigest,
  formatOrthogonalCapsuleToken,
} from '../engineStateCapsuleStore.js'

describe('Orthogonal EngineStateCapsule nativeSessionId decoupling & legacy remotev4 compat (OCV5-1185 P1-2A)', () => {
  const tempDirs: string[] = []
  const makeDir = (prefix: string) => {
    const dir = mkdtempSync(join(tmpdir(), `ocv5-1185-s3-${prefix}-`))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('decouples legacy remotev4:<operationId>:<nativeId> on export and restores across new operations via pure or orthogonal tokens', async () => {
    const stateRoot = makeDir('state')
    const sourceRoot = makeDir('src')
    const targetRoot = makeDir('dst')

    const pureNativeId = '11111111-1111-4111-8111-111111111111'
    const legacyOpA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const legacyOpB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const legacyResumeTokenA = `remotev4:${legacyOpA}:${pureNativeId}`

    const relDir = join('sessions', '2026', '12', '10')
    const relRollout = `${relDir}/rollout-20261210T010000Z-${pureNativeId}.jsonl`
    mkdirSync(join(sourceRoot, relDir), { recursive: true })
    writeFileSync(join(sourceRoot, relRollout), '{"turn":1,"ok":true}\n', 'utf8')

    const store = new UniversalEngineStateCapsuleStore({
      blobStore: new InMemoryArtifactBlobStore(),
      stateRoot,
    })

    const exported = await store.exportCapsule({
      tenantId: 'c:99',
      sessionKey: 'agent:main:webchat:dm:ortho1',
      engine: 'codex',
      engineVersion: '1.0.0',
      placementEpoch: 2,
      nativeSessionId: legacyResumeTokenA,
      routingBinding: { profileId: 'prof-origin-1' },
      sourceRoot,
    })

    // Manifest holds pure credential-free nativeSessionId; operationId/profileId stay in routingBinding sidecar
    assert.equal(exported.manifest.nativeSessionId, pureNativeId)
    assert.equal(
      exported.capsuleDigest,
      computeCapsuleDigest(exported.manifest.capsuleId, pureNativeId),
    )
    assert.deepEqual(exported.routingBinding, {
      operationId: legacyOpA,
      profileId: 'prof-origin-1',
    })

    const orthoToken = formatOrthogonalCapsuleToken(exported.capsuleDigest, pureNativeId)

    // Import using orthogonal token OR a different operation's legacy token succeeds cleanly
    const imported = await store.importCapsule({
      tenantId: 'c:99',
      capsuleId: exported.manifest.capsuleId,
      targetRoot,
      expectedSessionKey: 'agent:main:webchat:dm:ortho1',
      expectedEngine: 'codex',
      expectedNativeSessionId: orthoToken,
      targetEngineVersion: '1.0.0',
    })
    assert.equal(imported.status, 'imported')
    if (imported.status === 'imported') {
      assert.equal(imported.manifest.nativeSessionId, pureNativeId)
      assert.equal(imported.capsuleDigest, exported.capsuleDigest)
      assert.deepEqual(imported.routingBinding, {
        operationId: legacyOpA,
        profileId: 'prof-origin-1',
      })
    }
    assert.equal(readFileSync(join(targetRoot, relRollout), 'utf8'), '{"turn":1,"ok":true}\n')

    // Rejection tracking normalizes legacy remotev4: and orthocapsule: tokens to the same pure nativeSessionId
    const sessionKey = 'agent:main:webchat:dm:ortho1'
    assert.equal(store.isRejectedResumeId(sessionKey, pureNativeId), false)
    store.recordRejectedResumeId(sessionKey, `remotev4:${legacyOpB}:${pureNativeId}`)
    assert.equal(store.isRejectedResumeId(sessionKey, pureNativeId), true)
    assert.equal(store.isRejectedResumeId(sessionKey, orthoToken), true)
    assert.equal(store.isRejectedResumeId(sessionKey, legacyResumeTokenA), true)

    // Resume ladder treats rejected legacy composite token as rejected for Tier 1 hot_native
    const ladder = await store.resolveResumeLadder({
      tenantId: 'c:99',
      sessionKey,
      placementEpoch: 3,
      sourceEngine: 'codex',
      targetEngine: 'codex',
      nativeSessionId: `remotev4:${legacyOpB}:${pureNativeId}`,
      hotNativeAvailable: true,
      targetCwd: targetRoot,
      records: [],
    })
    assert.notEqual(ladder.subTier, '1')
  })
})

describe('RoundtableSession parent yieldSlot lifecycle & SingleTrackStreamDeduper (OCV5-1185 P1-1B / P1-2B)', () => {
  const tempDirs: string[] = []
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('yields parent slot during roundtable member execution, restores afterward, cancels rootTurnId on interrupt(), and clears on conclude()', async () => {
    const workspaceDir = mkdtempSync(join(tmpdir(), 'ocv5-1185-rt-yield-'))
    tempDirs.push(workspaceDir)
    const coordinator = new SlotYieldCoordinator()
    const observedYieldDuringSeat: boolean[] = []
    const observedYieldDuringJudge: boolean[] = []

    const member: RoundtableMember = {
      name: 'architect',
      displayName: '方案架构',
      model: 'antigravity-gemini-4-neon',
      family: 'google',
      agentId: 'main',
      stance: '方案架构视角',
      status: 'waiting',
      joinedAtRound: 1,
      turnsCompleted: 0,
      costUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
    }

    const session = new RoundtableSession({
      roundtableId: 'rt_yield_proof',
      sessionKey: 'agent:main:webchat:dm:rt_parent_1',
      sessionId: 'rt_parent_1',
      rootTurnId: 'root-turn-rt-1',
      slotYieldCoordinator: coordinator,
      topic: '父子槽位让渡验证',
      workspaceDir,
      leaderModel: 'antigravity-gemini-4-neon',
      parentAgentId: 'main',
      roundsPerCycle: 1,
      members: [member],
      callbacks: { onSnapshot: () => {} },
      runMemberTurn: async () => {
        const snap = session.getSlotYieldSnapshot()
        observedYieldDuringSeat.push(Boolean(snap?.parentSpanYielded))
        return { ok: true, output: '[tag: position] 父槽位已让渡' }
      },
      runJudgeTurn: async () => {
        observedYieldDuringJudge.push(Boolean(session.getSlotYieldSnapshot()?.parentSpanYielded))
        return {
          ok: true,
          output: JSON.stringify({
            verdict: 'NEED_USER_DECISION',
            reason: 'awaiting user confirmation',
            whiteboard: {
              consensus: ['槽位让渡生效'],
              conflicts: [],
              decisionsNeeded: ['确认合入？'],
              nextFocus: [],
              summary: '待确认',
            },
            resolutionTitle: '决议',
            resolutionSummary: '通过',
            resolutionSections: {
              conclusion: '通过',
              rationaleAndTradeoffs: '无饥饿',
              actionPlan: '合入',
              risksAndVerification: '单测覆盖',
            },
          }),
        }
      },
    })

    // Before runInitial, parent span is registered and NOT yielded
    assert.equal(session.getSlotYieldSnapshot()?.parentSpanYielded, false)

    const outcome = await session.runInitial()
    assert.equal(outcome.stage, 'paused_for_user')
    assert.deepEqual(observedYieldDuringSeat, [true])
    assert.deepEqual(observedYieldDuringJudge, [true])
    // Restored immediately after yielded phases complete while paused_for_user
    assert.equal(session.getSlotYieldSnapshot()?.parentSpanYielded, false)

    // Calling interrupt() propagates rootTurnId cancellation to attached child spans
    const cancelledChildReasons: string[] = []
    coordinator.attachChildSpan({
      childSpanId: 'child-after-check',
      rootTurnId: session.rootTurnId,
      onCancel: (r) => cancelledChildReasons.push(r),
    })
    await session.interrupt('chair_abort')
    assert.deepEqual(cancelledChildReasons, ['chair_abort'])

    // Concluding clears the parent span registration cleanly
    await session.conclude({ note: 'ship it' })
    assert.equal(session.getSlotYieldSnapshot(), null)
  })

  it('deduplicates overlapping presentation/security deltas on a single track while preserving same-source repeats', () => {
    const deduper = new SingleTrackStreamDeduper()

    // Presentation followed by matching security delta -> emitted once
    const p1 = deduper.ingestDelta({ channel: 'reasoning', delta: 'step 1 ', source: 'presentation' })
    const s1 = deduper.ingestDelta({ channel: 'reasoning', delta: 'step 1 ', source: 'security' })
    assert.equal(p1?.delta, 'step 1 ')
    assert.equal(s1, null)

    // Security followed by matching presentation delta -> emitted once
    const s2 = deduper.ingestDelta({ channel: 'answer', delta: 'hello', source: 'security' })
    const p2 = deduper.ingestDelta({ channel: 'answer', delta: 'hello', source: 'presentation' })
    assert.equal(s2?.delta, 'hello')
    assert.equal(p2, null)

    // Legitimate repeated identical tokens on the SAME source are never dropped
    const rA = deduper.ingestDelta({ channel: 'answer', delta: '!', source: 'security' })
    const rB = deduper.ingestDelta({ channel: 'answer', delta: '!', source: 'security' })
    assert.equal(rA?.delta, '!')
    assert.equal(rB?.delta, '!')

    // Tool/compaction barrier resets pending lookahead cleanly
    deduper.ingestDelta({ channel: 'answer', delta: 'after', source: 'presentation' })
    deduper.onBarrier()
    const postBarrier = deduper.ingestDelta({ channel: 'answer', delta: 'after', source: 'security' })
    assert.equal(postBarrier?.delta, 'after')
  })
})
