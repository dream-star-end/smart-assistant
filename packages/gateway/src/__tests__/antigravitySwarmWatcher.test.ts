/**
 * Antigravity native swarm watcher, session-scoped brain isolation, symlink
 * defense, baseline/empty-run guard, live-units fallback, UTF-8 byte-bounded
 * persistence, and tool output sanitization tests (OCV5-809).
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/antigravitySwarmWatcher.test.ts
 */
import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  LIVE_UNITS_REDUCER_EPOCH,
  SWARM_BOARD_TOOL_NAME,
  continueReduceLiveFrames,
  extractSwarmMentions,
  foldLiveUnitStateForCheckpoint,
  mergeSwarmSnapshots,
  mergeSwarmSnapshotsStrict,
  parseSwarmSlashCommand,
  reduceLiveFrames,
  serveLiveUnits,
  type SwarmSnapshot,
} from '@openclaude/protocol'
import {
  antigravitySessionBrainDir,
  cleanupAntigravityLaunch,
  projectAntigravityPlatform,
} from '../engine/antigravityPlatform.js'
import {
  AntigravitySwarmWatcher,
  IncrementalTranscriptTelemetryCache,
  buildDurableSwarmBoardInput,
  compactSwarmSnapshotForPersistence,
  formatSwarmWorkingDetail,
  getSwarmRealRootResolveCount,
  isSwarmActivatingToolCall,
  parseMemberTranscriptTail,
  readAntigravitySwarmSnapshot,
  resetSwarmRealRootCache,
  settleSwarmSnapshotTerminal,
} from '../engine/antigravitySwarmWatcher.js'
import { handleAntigravityLine, type AntigravityStreamHost } from '../engine/antigravity/streamProtocol.js'
import type { TurnContext } from '../engine/antigravity/types.js'
import {
  readBoundedFileWithinRoot,
  readBoundedFileWithinRootAsync,
} from '../engine/antigravitySwarmTelemetry.js'
import {
  antigravityProductToolName,
  antigravityToolOutput,
  sanitizeSwarmToolOutput,
} from '../engine/antigravityToolNormalize.js'

const COORD_CONV = '11111111-1111-4111-8111-111111111111'
const WORKER_CONV = '22222222-2222-4222-8222-222222222222'
const VERIFIER_CONV = '33333333-3333-4333-8333-333333333333'
const OTHER_CONV = '44444444-4444-4444-8444-444444444444'

async function writeSwarmFixture(brainDir: string): Promise<{ swarmDir: string }> {
  const swarmDir = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm')
  const workerLogDir = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs')
  const verifierLogDir = path.join(brainDir, VERIFIER_CONV, '.system_generated', 'logs')
  await mkdir(swarmDir, { recursive: true })
  await mkdir(workerLogDir, { recursive: true })
  await mkdir(verifierLogDir, { recursive: true })

  await writeFile(
    path.join(swarmDir, 'members.json'),
    JSON.stringify({
      title: '解析器重构',
      channels: {
        parser: { topic: '词法与语法解析' },
      },
      members: {
        coordinator: {
          conversation_id: COORD_CONV,
          role: 'coordinator',
          model: 'gemini-4-neon-high',
          last_read_seq: 2,
          killed: false,
        },
        parser: {
          conversation_id: WORKER_CONV,
          role: 'worker',
          model: 'gemini-4-neon-high',
          channels: ['parser'],
          last_read_seq: 1,
          killed: false,
        },
        verifier: {
          conversation_id: VERIFIER_CONV,
          role: 'verifier',
          model: 'gemini-4-neon-high',
          wake_mode: 'mentions',
          last_read_seq: 2,
          killed: false,
        },
        retired: {
          role: 'worker',
          killed: true,
        },
      },
    }),
  )

  await writeFile(
    path.join(swarmDir, 'board.jsonl'),
    [
      JSON.stringify({
        seq: 1,
        agent: 'coordinator',
        channel: 'parser',
        text: '@parser 请先重构 src/parser.ts，完成后通知 @verifier',
        time: '2026-11-20T00:10:00.000Z',
      }),
      JSON.stringify({
        seq: 2,
        agent: 'parser',
        channel: 'parser',
        text: '@verifier 已完成 #1 的解析器改动，请复核单测。@#parser 进度已同步',
        time: '2026-11-20T00:12:00.000Z',
      }),
    ].join('\n') + '\n',
  )

  await writeFile(
    path.join(workerLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-20T00:10:05.000Z' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        tool_calls: [{ name: 'edit_file', arguments: { Path: '/repo/src/parser.ts' } }],
        created_at: '2026-11-20T00:11:30.000Z',
      }),
    ].join('\n') + '\n',
  )

  await writeFile(
    path.join(verifierLogDir, 'transcript.jsonl'),
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
    ].join('\n') + '\n',
  )

  return { swarmDir }
}

test('readAntigravitySwarmSnapshot reads members, transcripts, channels, mentions and unread counts', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-watch-'))
  try {
    await writeSwarmFixture(brainDir)
    const snap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 1,
    })
    assert.ok(snap)
    assert.equal(snap.title, '解析器重构')
    assert.equal(snap.totalPosts, 2)
    assert.equal(snap.posts.length, 2)
    assert.deepEqual(snap.posts[0]?.mentions, ['parser', 'verifier'])
    assert.deepEqual(snap.posts[1]?.mentions, ['verifier', '#parser'])

    const parser = snap.members.find((m) => m.name === 'parser')
    assert.ok(parser)
    assert.equal(parser.status, 'working')
    assert.equal(parser.activity, '编辑 parser.ts')
    assert.equal(parser.stepCount, 2)
    assert.equal(parser.unreadCount, 1)

    const verifier = snap.members.find((m) => m.name === 'verifier')
    assert.ok(verifier)
    assert.equal(verifier.status, 'waiting')
    assert.equal(verifier.role, 'verifier')
    assert.equal(verifier.unreadCount, 0)

    const retired = snap.members.find((m) => m.name === 'retired')
    assert.ok(retired)
    assert.equal(retired.status, 'killed')

    const parserChannel = snap.channels.find((c) => c.name === 'parser')
    assert.ok(parserChannel)
    assert.equal(parserChannel.postCount, 2)
    assert.equal(parserChannel.topic, '词法与语法解析')

    assert.match(formatSwarmWorkingDetail(snap), /解析器重构/)
    assert.match(formatSwarmWorkingDetail(snap), /2 条讨论/)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('BLOCKER 1: seedBaselineOnStart ignores untouched historical boards until turn mutation or activateTurnSwarm', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-baseline-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    const emitted: Array<{ rev: number; totalPosts: number }> = []
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emitted.push({ rev: snap.revision, totalPosts: snap.totalPosts }),
    })
    watcher.start()
    watcher.kick()
    assert.equal(emitted.length, 0, 'ordinary follow-up must not emit historical board')
    assert.equal(watcher.hasTurnActivity(), false)

    // Coordinator-only transcript advance (normal USER_INPUT on an ordinary follow-up)
    // must NOT reactivate or emit the historical swarm board.
    const coordLogDir = path.join(brainDir, COORD_CONV, '.system_generated', 'logs')
    await mkdir(coordLogDir, { recursive: true })
    await writeFile(
      path.join(coordLogDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-20T01:00:00.000Z' })}\n`,
    )
    watcher.kick()
    assert.equal(emitted.length, 0, 'coordinator-only USER_INPUT must not emit historical board')
    assert.equal(watcher.hasTurnActivity(), false)
    assert.equal(watcher.stopAndReadFinal('completed'), null, 'untouched follow-up must not persist duplicate board')

    // Case 2: explicit swarm tool calls activateTurnSwarm -> immediately emits existing board
    const emitted2: Array<{ rev: number; totalPosts: number }> = []
    const watcher2 = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emitted2.push({ rev: snap.revision, totalPosts: snap.totalPosts }),
    })
    watcher2.start()
    assert.equal(emitted2.length, 0)
    watcher2.activateTurnSwarm()
    assert.equal(emitted2.length, 1)
    assert.equal(watcher2.hasTurnActivity(), true)
    const settled2 = watcher2.stopAndReadFinal('completed')
    assert.ok(settled2)
    assert.equal(settled2.phase, 'completed')

    // Case 3: real disk change during resumed turn flips turnActive and emits
    const emitted3: Array<{ rev: number; totalPosts: number }> = []
    const watcher3 = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emitted3.push({ rev: snap.revision, totalPosts: snap.totalPosts }),
    })
    watcher3.start()
    assert.equal(emitted3.length, 0)
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'coordinator',
        text: '[done] 新增汇报',
      })}\n`,
    )
    watcher3.kick()
    assert.equal(emitted3.length, 1)
    assert.equal(emitted3[0]?.totalPosts, 3)
    assert.equal(watcher3.hasTurnActivity(), true)
    const settled3 = watcher3.stopAndReadFinal('interrupted')
    assert.ok(settled3)
    assert.equal(settled3.phase, 'interrupted')
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('BLOCKER 2: watcher rejects intermediate directory symlinks and isolates session brains', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'oc-swarm-boundary-'))
  const prevHome = process.env.OPENCLAUDE_HOME
  process.env.OPENCLAUDE_HOME = root
  try {
    // 1. Two distinct OpenClaude sessions receive distinct sessionBrainDirs
    const projA = projectAntigravityPlatform({
      credential: { accessToken: 'tok', accessTokenExpiresAt: '2026-12-01T00:00:00Z' },
      agentId: 'main',
      sessionKey: 'agent:main:webchat:dm:session-A',
      gatewayPort: 18789,
      gatewayToken: '',
      delegationDepth: 0,
    })
    const projB = projectAntigravityPlatform({
      credential: { accessToken: 'tok', accessTokenExpiresAt: '2026-12-01T00:00:00Z' },
      agentId: 'main',
      sessionKey: 'agent:main:webchat:dm:session-B',
      gatewayPort: 18789,
      gatewayToken: '',
      delegationDepth: 0,
    })
    assert.notEqual(projA.sessionBrainDir, projB.sessionBrainDir)
    await writeSwarmFixture(projA.sessionBrainDir)
    assert.ok(readAntigravitySwarmSnapshot({ brainDir: projA.sessionBrainDir, conversationId: COORD_CONV, phase: 'running', revision: 1 }))
    assert.equal(readAntigravitySwarmSnapshot({ brainDir: projB.sessionBrainDir, conversationId: COORD_CONV, phase: 'running', revision: 1 }), null)

    // 2. Intermediate symlink in B pointing at A's conversation dir is rejected
    symlinkSync(path.join(projA.sessionBrainDir, COORD_CONV), path.join(projB.sessionBrainDir, COORD_CONV))
    assert.equal(
      readAntigravitySwarmSnapshot({ brainDir: projB.sessionBrainDir, conversationId: COORD_CONV, phase: 'running', revision: 1 }),
      null,
      'symlinked coordinator dir must be rejected',
    )

    // 3. Symlinked member transcript dir inside A is ignored (transcript not leaked)
    const outsideDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-outside-'))
    const outsideLogs = path.join(outsideDir, '.system_generated', 'logs')
    await mkdir(outsideLogs, { recursive: true })
    await writeFile(
      path.join(outsideLogs, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'ERROR_MESSAGE', status: 'ERROR', content: 'SECRET_LEAK' })}\n`,
    )
    symlinkSync(outsideDir, path.join(projA.sessionBrainDir, OTHER_CONV))
    await writeFile(
      path.join(projA.sessionBrainDir, COORD_CONV, '.system_generated', 'swarm', 'members.json'),
      JSON.stringify({
        title: '边界验证',
        members: {
          escaped: { conversation_id: OTHER_CONV, role: 'worker', killed: false },
        },
      }),
    )
    const snapA = readAntigravitySwarmSnapshot({
      brainDir: projA.sessionBrainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 2,
    })
    assert.ok(snapA)
    const escaped = snapA.members.find((m) => m.name === 'escaped')
    assert.ok(escaped)
    assert.equal(escaped.lastError, undefined, 'symlinked member dir transcript must not be read')
    assert.equal(escaped.stepCount, 0)

    // 4. Launch cleanup preserves sessionBrainDir across sequential turns
    const launchBrainA = path.join(projA.launchHome, '.gemini', 'antigravity-cli', 'brain')
    assert.equal(lstatSync(launchBrainA).isSymbolicLink(), true)
    cleanupAntigravityLaunch(projA)
    cleanupAntigravityLaunch(projB)
    assert.equal(existsSync(projA.launchHome), false)
    assert.equal(
      existsSync(
        path.join(
          antigravitySessionBrainDir(projA.root, 'agent:main:webchat:dm:session-A'),
          COORD_CONV,
          '.system_generated',
          'swarm',
          'members.json',
        ),
      ),
      true,
    )
    await rm(outsideDir, { recursive: true, force: true })
  } finally {
    if (prevHome === undefined) delete process.env.OPENCLAUDE_HOME
    else process.env.OPENCLAUDE_HOME = prevHome
    await rm(root, { recursive: true, force: true })
  }
})

test('OCV5-819 L2: reduceLiveFrames natively folds swarm_snapshot (full + delta) into a single latest-wins SwarmBoard unit and pins it in first pack', () => {
  assert.equal(LIVE_UNITS_REDUCER_EPOCH, '4')
  const baseSnap: SwarmSnapshot = {
    swarmId: COORD_CONV,
    title: '运行中蜂群',
    phase: 'running',
    revision: 1,
    updatedAt: 1000,
    postsMode: 'full',
    members: [
      { name: 'coordinator', role: 'coordinator', status: 'waiting', stepCount: 1, unreadCount: 0 },
      { name: 'parser', role: 'worker', status: 'working', workspace: 'share', stepCount: 2, unreadCount: 0 },
    ],
    channels: [{ name: 'main', memberCount: 2, postCount: 1 }],
    posts: [{ seq: 1, agent: 'coordinator', text: '任务开始', channel: 'main', mentions: [] }],
    totalPosts: 1,
  }
  const deltaSnap: SwarmSnapshot = {
    ...baseSnap,
    revision: 2,
    updatedAt: 2000,
    postsMode: 'delta',
    deltaBaseSeq: 1,
    posts: [{ seq: 2, agent: 'parser', text: '完成解析模块', channel: 'main', mentions: ['coordinator'] }],
    totalPosts: 2,
  }
  const staleSnap: SwarmSnapshot = {
    ...baseSnap,
    title: '旧标题不应覆盖',
    revision: 1,
  }
  const folded = reduceLiveFrames([
    {
      recordId: 'r-6',
      streamKey: 's1:gen0',
      clientMessageId: 'cmid-1',
      payload: {
        type: 'outbound.message',
        frameSeq: 6,
        sessionKey: 'agent:main:webchat:dm:s1',
        blocks: [{ kind: 'text', messageId: 'm-1', text: '正在协调' }],
      },
    },
    {
      recordId: 'r-7',
      streamKey: 's1:gen0',
      clientMessageId: 'cmid-1',
      payload: {
        type: 'outbound.message',
        frameSeq: 7,
        sessionKey: 'agent:main:webchat:dm:s1',
        blocks: [{ kind: 'swarm_snapshot', blockId: 'agy-swarm-11111111-t0', snapshot: baseSnap }],
      },
    },
    {
      recordId: 'r-8',
      streamKey: 's1:gen0',
      clientMessageId: 'cmid-1',
      payload: {
        type: 'outbound.message',
        frameSeq: 8,
        sessionKey: 'agent:main:webchat:dm:s1',
        blocks: [{ kind: 'text', messageId: 'm-1', text: '继续汇报' }],
      },
    },
  ])
  assert.equal(folded.ok, true)
  if (!folded.ok) throw new Error('expected ok')
  // Sideband swarm_snapshot must NOT split streaming text into two separate units
  const textUnits = folded.state.units.filter((u) => u.kind === 'text')
  assert.equal(textUnits.length, 1)
  assert.equal(textUnits[0]?.text, '正在协调继续汇报')

  // Continue reducing delta + stale frames incrementally (simulating checkpoint continuation)
  const checkpoint = foldLiveUnitStateForCheckpoint(folded.state)
  assert.ok(checkpoint)
  const continued = continueReduceLiveFrames(checkpoint.state, [
    {
      recordId: 'r-9',
      streamKey: 's1:gen0',
      clientMessageId: 'cmid-1',
      payload: {
        type: 'outbound.message',
        frameSeq: 9,
        sessionKey: 'agent:main:webchat:dm:s1',
        blocks: [{ kind: 'swarm_snapshot', blockId: 'agy-swarm-11111111-t0', snapshot: deltaSnap }],
      },
    },
    {
      recordId: 'r-10',
      streamKey: 's1:gen0',
      clientMessageId: 'cmid-1',
      payload: {
        type: 'outbound.message',
        frameSeq: 10,
        sessionKey: 'agent:main:webchat:dm:s1',
        blocks: [{ kind: 'swarm_snapshot', blockId: 'agy-swarm-11111111-t0', snapshot: staleSnap }],
      },
    },
  ])
  assert.equal(continued.ok, true)
  if (!continued.ok) throw new Error('expected continued ok')

  const swarmUnits = continued.state.units.filter((u) => u.toolName === SWARM_BOARD_TOOL_NAME)
  assert.equal(swarmUnits.length, 1, 'multiple swarm_snapshot frames must fold into 1 unit')
  const env = swarmUnits[0]!.inputJson as { snapshot: SwarmSnapshot }
  assert.equal(env.snapshot.revision, 2)
  assert.equal(env.snapshot.title, '运行中蜂群')
  assert.deepEqual(env.snapshot.posts.map((p) => p.seq), [1, 2])
  assert.equal(env.snapshot.postsMode, undefined, 'folded snapshot is normalized full')

  // First pack pins still-open SwarmBoard even when n=1
  const page = serveLiveUnits(
    continued.state,
    { streamClientMessageIds: ['cmid-1'], openDispatch: true, hasTapeProjection: false, tapeProjectionVersion: 0 },
    { n: 1 },
  )
  assert.equal(page.degraded, false)
  assert.ok(page.units.some((u) => u.toolName === SWARM_BOARD_TOOL_NAME))
  assert.equal(page.resume?.frameSeq, 10)
})

test('OCV5-819 L1: watcher emits delta posts, coalesces activity-only churn, ignores lastActiveAt jitter, and emits structural changes immediately', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-delta-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    const parserLogs = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs')
    let fakeNow = 10_000
    const emitted: SwarmSnapshot[] = []
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      activityThrottleMs: 2_500,
      fullKeyframeIntervalEmits: 5,
      now: () => fakeNow,
      onSnapshot: (snap) => emitted.push(snap),
    })

    // 1. First emission is always full keyframe with both existing posts.
    watcher.start()
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0]!.postsMode, 'full')
    assert.equal(emitted[0]!.posts.length, 2)

    // 2. Pure timestamp jitter (same step_index/activity, different created_at) emits nothing.
    fakeNow += 500
    await writeFile(
      path.join(parserLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-20T00:00:00.000Z' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          created_at: '2026-11-20T00:00:09.999Z',
          tool_calls: [{ name: 'edit_file', arguments: { Path: '/repo/src/parser.ts' } }],
        }),
      ].join('\n') + '\n',
    )
    watcher.kick()
    assert.equal(emitted.length, 1, 'lastActiveAt-only change must not emit')

    // 3. Activity-only change within activityThrottleMs is coalesced (not emitted immediately).
    fakeNow += 400
    await writeFile(
      path.join(parserLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE', created_at: '2026-11-20T00:00:00.000Z' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          created_at: '2026-11-20T00:00:12.000Z',
          tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/src/lexer.ts' } }],
        }),
      ].join('\n') + '\n',
    )
    watcher.kick()
    assert.equal(emitted.length, 1, 'activity-only update within throttle window must coalesce')

    // 4. Structural change (new board post) bypasses activity throttle with 0ms delay and sends delta posts!
    fakeNow += 200
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'parser',
        channel: 'parser',
        text: '新增第 3 条增量帖',
      })}\n`,
    )
    watcher.kick()
    assert.equal(emitted.length, 2, 'new board post must emit immediately')
    assert.equal(emitted[1]!.postsMode, 'delta')
    assert.equal(emitted[1]!.deltaBaseSeq, 2)
    assert.deepEqual(emitted[1]!.posts.map((p) => p.seq), [3])

    // 5. Activity-only change AFTER throttle window emits delta with empty posts[] (tiny payload).
    fakeNow += 3_000
    await writeFile(
      path.join(parserLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ step_index: 0, type: 'USER_INPUT', status: 'DONE' }),
        JSON.stringify({
          step_index: 3,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          tool_calls: [{ name: 'write_file', arguments: { Path: '/repo/src/ast.ts' } }],
        }),
      ].join('\n') + '\n',
    )
    watcher.kick()
    assert.equal(emitted.length, 3)
    assert.equal(emitted[2]!.postsMode, 'delta')
    assert.equal(emitted[2]!.posts.length, 0, 'activity-only delta carries zero repeated posts')

    // Replaying all emitted wire snapshots through mergeSwarmSnapshots reconstructs full state losslessly.
    let reconstructed: SwarmSnapshot | null = null
    for (const frameSnap of emitted) {
      reconstructed = mergeSwarmSnapshots(reconstructed, frameSnap) ?? reconstructed
    }
    assert.ok(reconstructed)
    assert.deepEqual(reconstructed.posts.map((p) => p.seq), [1, 2, 3])
    assert.equal(reconstructed.totalPosts, 3)

    // Terminal snapshot is always full & clean.
    const finalSnap = watcher.stopAndReadFinal('completed')
    assert.ok(finalSnap)
    assert.equal(finalSnap.posts.length, 3)
    assert.equal(finalSnap.postsMode, undefined)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-819 B7: missing delta base fails closed in mergeSwarmSnapshotsStrict & reduceLiveFrames, and quiet keyframe timer self-heals', async () => {
  const full1: SwarmSnapshot = {
    swarmId: COORD_CONV,
    title: '防缺帖测试',
    phase: 'running',
    revision: 1,
    updatedAt: 1000,
    postsMode: 'full',
    members: [],
    channels: [{ name: 'main', memberCount: 1, postCount: 1 }],
    posts: [{ seq: 1, agent: 'coordinator', text: '帖1', channel: 'main', mentions: [] }],
    totalPosts: 1,
  }
  // Delta 3 assumes post #2 was seen (deltaBaseSeq=2), but post #2 is missing!
  const gappedDelta3: SwarmSnapshot = {
    ...full1,
    revision: 3,
    updatedAt: 3000,
    postsMode: 'delta',
    deltaBaseSeq: 2,
    posts: [{ seq: 3, agent: 'parser', text: '帖3', channel: 'main', mentions: [] }],
    totalPosts: 3,
  }
  const strict = mergeSwarmSnapshotsStrict(full1, gappedDelta3)
  assert.deepEqual(strict, { ok: false, reason: 'missing_base' })
  assert.equal(mergeSwarmSnapshots(full1, gappedDelta3), null)

  // reduceLiveFrames MUST fail closed to fallback instead of certifying [1, 3] and minting resume!
  const reduced = reduceLiveFrames([
    {
      recordId: 'r-1',
      streamKey: 'dispatch:g1:1',
      clientMessageId: 'cm-1',
      payload: {
        type: 'outbound.message',
        frameSeq: 1,
        sessionKey: 'agent:main:webchat:dm:s1',
        blocks: [{ kind: 'swarm_snapshot', blockId: 'agy-swarm-11111111-t0', snapshot: full1 }],
      },
    },
    {
      recordId: 'r-2',
      streamKey: 'dispatch:g1:1',
      clientMessageId: 'cm-1',
      payload: {
        type: 'outbound.message',
        frameSeq: 2,
        sessionKey: 'agent:main:webchat:dm:s1',
        blocks: [{ kind: 'swarm_snapshot', blockId: 'agy-swarm-11111111-t0', snapshot: gappedDelta3 }],
      },
    },
  ])
  assert.deepEqual(reduced, { ok: false, degraded: 'fallback' })

  // Quiet keyframe timer emits one authoritative full keyframe after delta goes quiet
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-quiet-kf-'))
  let watcher: AntigravitySwarmWatcher | undefined
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    const emitted: SwarmSnapshot[] = []
    // File I/O may take longer than the keyframe interval on a busy runner.
    // Control only frame eligibility; the quiet timer must still fire for real.
    const intervalMs = 40
    let now = 10_000
    watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      activityThrottleMs: 0,
      fullKeyframeIntervalEmits: 100,
      fullKeyframeIntervalMs: intervalMs,
      now: () => now,
      onSnapshot: (snap) => emitted.push(snap),
    })
    watcher.start()
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0]!.postsMode, 'full')
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'parser',
        channel: 'parser',
        text: '静默前最后一条',
      })}\n`,
    )
    now += intervalMs - 1
    watcher.kick()
    assert.equal(emitted.length, 2)
    assert.equal(emitted[1]!.postsMode, 'delta')
    assert.equal(emitted[1]!.deltaBaseSeq, 2)
    assert.deepEqual(emitted[1]!.posts.map((p) => p.seq), [3])
    // Wait for quiet keyframe timer without any new disk writes
    now += intervalMs
    await new Promise((r) => setTimeout(r, 2 * intervalMs))
    assert.equal(emitted.length, 3, 'quiet keyframe timer must emit one full self-heal snapshot')
    assert.equal(emitted[2]!.postsMode, 'full')
    assert.equal(emitted[2]!.posts.length, 3)
    assert.deepEqual(emitted[2]!.posts.map((p) => p.seq), [1, 2, 3])

    // At the exact deadline a new post must instead produce an immediate full frame.
    const board = path.join(swarmDir, 'board.jsonl')
    const next = { seq: 4, agent: 'parser', channel: 'parser', text: '到期后新帖' }
    await writeFile(board, readFileSync(board, 'utf8') + JSON.stringify(next) + '\n')
    now += intervalMs
    watcher.kick()
    assert.equal(emitted.length, 4)
    assert.equal(emitted[3]!.postsMode, 'full')
    assert.deepEqual(emitted[3]!.posts.map((p) => p.seq), [1, 2, 3, 4])
  } finally {
    watcher?.stop()
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('NON-BLOCKING 1 & BLOCKER 7: UTF-8 byte-bounded durable envelope + disk-free terminal settlement', () => {
  const bigPosts = Array.from({ length: 120 }, (_, i) => ({
    seq: i + 1,
    agent: i % 2 === 0 ? 'parser' : 'verifier',
    channel: 'main',
    text: `@coordinator 第 ${i + 1} 条全中文超长汇报：${'高密度汉字内容测试字节上限'.repeat(120)}`,
    mentions: ['coordinator'],
  }))
  const manyMembers = Array.from({ length: 32 }, (_, i) => ({
    name: `中文成员编号_${i}_${'长名'.repeat(10)}`,
    role: 'worker' as const,
    status: 'working' as const,
    stepCount: i + 1,
    unreadCount: 2,
    activity: '正在深度分析多模块并行架构并持续写入测试报告'.repeat(4),
    lastError: '中文错误摘要'.repeat(20),
  }))
  const snap = {
    swarmId: COORD_CONV,
    title: '超大型全中文重构蜂群标题'.repeat(6),
    phase: 'running' as const,
    revision: 99,
    updatedAt: Date.now(),
    members: manyMembers,
    channels: Array.from({ length: 24 }, (_, i) => ({
      name: `频道_${i}_${'主题'.repeat(4)}`,
      topic: '全中文讨论频道说明'.repeat(8),
      memberCount: 5,
      postCount: 10,
    })),
    posts: bigPosts,
    totalPosts: 120,
  }
  const settled = settleSwarmSnapshotTerminal(snap, 'interrupted')
  assert.equal(settled.phase, 'interrupted')
  assert.equal(settled.revision, 100)
  assert.ok(settled.members.every((m) => m.status === 'waiting'))

  const compact = compactSwarmSnapshotForPersistence(settled, 13_000)
  const envelope = buildDurableSwarmBoardInput(settled, 13_000)
  const utf8Bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8')
  assert.ok(utf8Bytes <= 13_000, `expected <= 13000 UTF-8 bytes, got ${utf8Bytes}`)
  assert.equal(compact.totalPosts, 120)
  assert.ok((compact.truncatedPosts ?? 0) > 0)
})

test('AntigravitySwarmWatcher deduplicates unchanged snapshots, reacts to new posts, and settles on stopAndReadFinal', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-poll-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    const emitted: Array<{ rev: number; totalPosts: number; phase: string }> = []
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      onSnapshot: (snap) => {
        emitted.push({ rev: snap.revision, totalPosts: snap.totalPosts, phase: snap.phase })
      },
    })
    watcher.start()
    watcher.kick() // unchanged -> deduplicated
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0]?.rev, 1)

    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'coordinator',
        text: '[done] 解析器重构完成',
      })}\n`,
    )
    watcher.kick()
    assert.equal(emitted.length, 2)
    assert.equal(emitted[1]?.totalPosts, 3)

    const finalSnap = watcher.stopAndReadFinal('completed')
    assert.ok(finalSnap)
    assert.equal(finalSnap.phase, 'completed')
    assert.ok(finalSnap.revision > emitted[1]!.rev)
    assert.ok(finalSnap.members.every((m) => m.status !== 'working'))
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('swarm tool normalization strips local open_board URLs and parses /swarm slash commands', () => {
  assert.equal(antigravityProductToolName('swarm'), 'SwarmManage')
  assert.equal(antigravityProductToolName('post_message'), 'SwarmPost')
  assert.equal(antigravityProductToolName('read_board'), 'SwarmReadBoard')
  assert.equal(antigravityProductToolName('swarm_wait'), 'SwarmWait')
  assert.equal(antigravityProductToolName('read_file'), 'Read')
  assert.equal(antigravityProductToolName('edit_file'), 'Edit')

  const cleaned = antigravityToolOutput(
    JSON.stringify({ ok: true, name: 'parser', open_board: 'http://127.0.0.1:43210/board' }),
    'swarm',
  )
  assert.equal(cleaned.includes('open_board'), false)
  assert.equal(cleaned.includes('parser'), true)
  assert.equal(sanitizeSwarmToolOutput('ok\nopen_board: /swarm board\ndone'), 'ok\n\ndone')

  assert.deepEqual(parseSwarmSlashCommand('/swarm 重构路由模块'), { matched: true, task: '重构路由模块' })
  assert.deepEqual(parseSwarmSlashCommand('/swarm'), { matched: true, task: '' })
  assert.equal(parseSwarmSlashCommand('/swarming hello'), null)
  assert.deepEqual(extractSwarmMentions('hi @parser and @#ui, not a@b.com'), ['parser', '#ui'])

  const errSummary = parseMemberTranscriptTail(
    JSON.stringify({ step_index: 4, type: 'ERROR_MESSAGE', status: 'ERROR', content: 'quota exceeded' }),
  )
  assert.equal(errSummary.failed, true)
  assert.equal(errSummary.stepCount, 5)
})

test('incremental transcript telemetry accumulates elapsedMs, inputTokens, outputTokens and toolCalls across appends without re-reading earlier bytes', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-telemetry-'))
  try {
    await writeSwarmFixture(brainDir)
    const workerLogPath = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')

    // Write initial steps with usage + 2 tool calls
    const step0 = JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      status: 'DONE',
      created_at: '2026-11-20T00:10:00.000Z',
    })
    const step1 = JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      usage: { input_tokens: 1200, output_tokens: 340 },
      tool_calls: [
        { name: 'read_file', arguments: { Path: '/repo/a.ts' } },
        { name: 'edit_file', arguments: { Path: '/repo/a.ts' } },
      ],
      created_at: '2026-11-20T00:10:15.000Z',
    })
    await writeFile(workerLogPath, `${step0}\n${step1}\n`)

    const cache = new IncrementalTranscriptTelemetryCache()
    const snap1 = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 1,
      now: Date.parse('2026-11-20T00:10:20.000Z'),
      telemetryCache: cache,
    })
    const parser1 = snap1?.members.find((m) => m.name === 'parser')
    assert.ok(parser1)
    assert.equal(parser1.inputTokens, 1200)
    assert.equal(parser1.outputTokens, 340)
    assert.equal(parser1.toolCalls, 2)
    assert.equal(parser1.elapsedMs, 20_000)

    // Append a second planner step with camelCase token_usage + 1 tool call
    const step2 = JSON.stringify({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      token_usage: { promptTokens: 800, completionTokens: 210 },
      tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'npm test' } }],
      created_at: '2026-11-20T00:10:45.000Z',
    })
    await writeFile(workerLogPath, `${step0}\n${step1}\n${step2}\n`)

    const snap2 = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 2,
      now: Date.parse('2026-11-20T00:10:50.000Z'),
      telemetryCache: cache,
    })
    const parser2 = snap2?.members.find((m) => m.name === 'parser')
    assert.ok(parser2)
    assert.equal(parser2.inputTokens, 2000)
    assert.equal(parser2.outputTokens, 550)
    assert.equal(parser2.toolCalls, 3)
    assert.equal(parser2.elapsedMs, 50_000)

    // Verifier has no usage/toolCalls -> optional telemetry fields stay omitted (100% backwards-compatible)
    const verifier2 = snap2?.members.find((m) => m.name === 'verifier')
    assert.ok(verifier2)
    assert.equal(verifier2.inputTokens, undefined)
    assert.equal(verifier2.outputTokens, undefined)
    assert.equal(verifier2.toolCalls, undefined)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('B7: 4,000-line / ~442KB quiet transcript with multi-byte UTF-8 drains to exact 4,000 total (never stuck at partial 1,190/2,371) and marks partial during backlog', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-b7-4000-'))
  try {
    await writeSwarmFixture(brainDir)
    const workerLogPath = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')

    // Build 4,000 lines (~440KB+), including multi-byte CJK chars so 128KiB chunks cut mid-character
    const lines: string[] = []
    const baseMs = Date.parse('2026-11-20T00:00:00.000Z')
    for (let i = 0; i < 4000; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          content: `中文遥测步-${i}`,
          usage: { input_tokens: 1, output_tokens: 2 },
          tool_calls: [{ name: 'read_file', arguments: { Path: `/repo/f${i}.ts` } }],
          created_at: new Date(baseMs + i * 1000).toISOString(),
        }),
      )
    }
    const payload = `${lines.join('\n')}\n`
    assert.ok(Buffer.byteLength(payload, 'utf8') > 400_000)
    await writeFile(workerLogPath, payload)

    const emitted: SwarmSnapshot[] = []
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      activityThrottleMs: 0,
      onSnapshot: (snap) => emitted.push(snap),
    })

    // First tick scans 128KiB chunk → MUST honestly mark telemetryPartial=true while backlog remains
    watcher.start()
    assert.ok(emitted.length >= 1)
    const firstParser = emitted[0]!.members.find((m) => m.name === 'parser')!
    assert.ok((firstParser.inputTokens ?? 0) > 0 && (firstParser.inputTokens ?? 0) < 4000)
    assert.equal(firstParser.telemetryPartial, true)

    // Allow quiet-log backlog catch-up timers to advance even with ZERO file mtime changes
    await new Promise((r) => setTimeout(r, 150))

    // Terminal stopAndReadFinal drains remaining backlog to EOF and reports exact 4,000
    const finalSnap = watcher.stopAndReadFinal('completed')
    assert.ok(finalSnap)
    const finalParser = finalSnap.members.find((m) => m.name === 'parser')!
    assert.equal(finalParser.inputTokens, 4000)
    assert.equal(finalParser.outputTokens, 8000)
    assert.equal(finalParser.toolCalls, 4000)
    assert.equal(finalParser.telemetryPartial, undefined)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('B7: budget-capped telemetry scanner marks partial=true honestly and resets cleanly on file rotation', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-b7-budget-'))
  try {
    await writeSwarmFixture(brainDir)
    const workerLogPath = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')
    const chunk = Array.from({ length: 120 }, (_, i) =>
      JSON.stringify({
        step_index: i,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        usage: { input_tokens: 10 },
      }),
    ).join('\n') + '\n'
    await writeFile(workerLogPath, chunk)

    // Budget smaller than file size -> partial MUST stay true even when drainAll=true
    const tinyCache = new IncrementalTranscriptTelemetryCache(4096, 4096)
    const partialSnap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'completed',
      revision: 1,
      telemetryCache: tinyCache,
      drainTelemetry: true,
    })
    const pMember = partialSnap?.members.find((m) => m.name === 'parser')
    assert.equal(pMember?.telemetryPartial, true)
    assert.ok((pMember?.inputTokens ?? 0) < 1200)

    // Truncate/rotate file -> cursor resets cleanly to new smaller file
    await writeFile(
      workerLogPath,
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', usage: { input_tokens: 77 } })}\n`,
    )
    const afterRotate = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 2,
      telemetryCache: tinyCache,
    })
    const rMember = afterRotate?.members.find((m) => m.name === 'parser')
    assert.equal(rMember?.inputTokens, 77)
    assert.equal(rMember?.telemetryPartial, undefined)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('B7: trailing half-written JSON at EOF marks telemetryPartial=true on both live and terminal drain; complete JSON without trailing newline does not false-positive', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-b7-tail-'))
  try {
    await writeSwarmFixture(brainDir)
    const workerLogPath = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')
    const line1 = JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      usage: { input_tokens: 7 },
    })

    // 1) Complete JSON without trailing newline -> partial MUST be false/undefined
    await writeFile(workerLogPath, line1)
    const cacheNoNl = new IncrementalTranscriptTelemetryCache()
    const snapNoNl = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'completed',
      revision: 1,
      telemetryCache: cacheNoNl,
      drainTelemetry: true,
    })
    const mNoNl = snapNoNl?.members.find((m) => m.name === 'parser')
    assert.equal(mNoNl?.inputTokens, 7)
    assert.equal(mNoNl?.telemetryPartial, undefined)

    // 2) Complete 7-token line + half-written trailing JSON -> partial MUST be true on BOTH live scan and terminal drain!
    const halfLine = '{"step_index":1,"type":"PLANNER_RESPONSE","usage":{"input_tokens":'
    await writeFile(workerLogPath, `${line1}\n${halfLine}`)
    const cache = new IncrementalTranscriptTelemetryCache()
    const liveSnap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 2,
      telemetryCache: cache,
    })
    const liveMember = liveSnap?.members.find((m) => m.name === 'parser')
    assert.equal(liveMember?.inputTokens, 7)
    assert.equal(liveMember?.telemetryPartial, true)

    const termSnap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'completed',
      revision: 3,
      telemetryCache: cache,
      drainTelemetry: true,
    })
    const termMember = termSnap?.members.find((m) => m.name === 'parser')
    assert.equal(termMember?.inputTokens, 7)
    assert.equal(termMember?.telemetryPartial, true)

    // 3) Once writer finishes the half-written line -> subtotal advances to 12 and telemetryPartial clears!
    await writeFile(workerLogPath, `${line1}\n${halfLine}5}}\n`)
    const healedSnap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'completed',
      revision: 4,
      telemetryCache: cache,
      drainTelemetry: true,
    })
    const healedMember = healedSnap?.members.find((m) => m.name === 'parser')
    assert.equal(healedMember?.inputTokens, 12)
    assert.equal(healedMember?.telemetryPartial, undefined)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-837: activity-only churn does not emit redundant full keyframes when no new posts arrived', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-no-bloat-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    const workerLog = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')
    const emitted: SwarmSnapshot[] = []
    let fakeNow = 1_000_000
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      activityThrottleMs: 0,
      fullKeyframeIntervalEmits: 2,
      fullKeyframeIntervalMs: 30,
      now: () => fakeNow,
      onSnapshot: (snap) => emitted.push(snap),
    })
    watcher.start()
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0]!.postsMode, 'full')

    // 4 activity-only transcript steps spanning well past fullKeyframeIntervalEmits (2) & Ms (30)
    // with ZERO new board posts -> must remain tiny deltas, zero redundant full frames!
    for (let step = 10; step < 14; step += 1) {
      fakeNow += 60_000
      await writeFile(
        workerLog,
        `${readFileSync(workerLog, 'utf8')}${JSON.stringify({
          step_index: step,
          type: 'PLANNER_RESPONSE',
          status: 'RUNNING',
          tool_calls: [{ name: 'read_file', arguments: { Path: `/tmp/f${step}.ts` } }],
        })}\n`,
      )
      watcher.kick()
    }
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(emitted.length, 5)
    for (let i = 1; i < emitted.length; i += 1) {
      assert.equal(emitted[i]!.postsMode, 'delta', `activity emission #${i} must stay delta`)
      assert.equal(emitted[i]!.posts.length, 0, `activity emission #${i} must not repeat posts`)
    }

    // Now a genuine new board post arrives -> emits delta (or full if due) and heals on quiet timer.
    fakeNow += 10
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'parser',
        channel: 'parser',
        text: '新增第 3 条真实讨论',
      })}\n`,
    )
    watcher.kick()
    assert.equal(emitted.length, 6)
    assert.equal(emitted[5]!.postsMode, 'full', 'new post after exceeded keyframe interval promotes to full keyframe')
    assert.equal(emitted[5]!.posts.length, 3)
    watcher.stop()
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-842: seedBaselineOnStart stays dormant when historical worker transcripts exceed 128KB telemetry chunk cap', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-large-baseline-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    const workerLog = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')
    // Write ~300 KB of historical worker steps (> 128 KB MAX_TELEMETRY_DELTA_BYTES)
    // so incremental scanning previously left `hasAnyBacklog() === true` after captureBaseline()
    // and falsely flipped `turnActive = true` on the very next poll tick.
    const stepCount = 320
    const pad = 'x'.repeat(850)
    const lines: string[] = []
    for (let i = 0; i < stepCount; i += 1) {
      lines.push(
        JSON.stringify({
          step_index: i,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(1_763_600_000_000 + i * 1_000).toISOString(),
          usage: { input_tokens: 100, output_tokens: 25 },
          tool_calls: [{ name: 'read_file', arguments: { Path: `/tmp/doc-${i}.md`, note: pad } }],
        }),
      )
    }
    await writeFile(workerLog, `${lines.join('\n')}\n`, 'utf8')
    assert.ok(Buffer.byteLength(readFileSync(workerLog, 'utf8'), 'utf8') > 256 * 1024)

    // 1. Ordinary follow-up turn with Swarm toggle OFF: must stay completely dormant
    // across multiple poll intervals + coordinator USER_INPUT append + explicit kick().
    const emitted: SwarmSnapshot[] = []
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 25,
      activityThrottleMs: 0,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emitted.push(snap),
    })
    watcher.start()
    await new Promise((r) => setTimeout(r, 120))
    const coordLogDir = path.join(brainDir, COORD_CONV, '.system_generated', 'logs')
    await mkdir(coordLogDir, { recursive: true })
    await writeFile(
      path.join(coordLogDir, 'transcript.jsonl'),
      `${JSON.stringify({
        step_index: 99,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-11-22T03:18:11.000Z',
      })}\n`,
      'utf8',
    )
    watcher.kick()
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(emitted.length, 0, 'dormant resumed turn with >128KB worker logs must never emit fake SwarmBoard')
    assert.equal(watcher.hasTurnActivity(), false)
    assert.equal(watcher.stopAndReadFinal('completed'), null)

    // 2. Explicit activateTurnSwarm() on the same >256KB fixture wakes immediately
    // and terminal stopAndReadFinal() still drains full historical telemetry accurately.
    const emittedActive: SwarmSnapshot[] = []
    const watcher2 = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      activityThrottleMs: 0,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emittedActive.push(snap),
    })
    watcher2.start()
    assert.equal(emittedActive.length, 0)
    watcher2.activateTurnSwarm()
    assert.ok(emittedActive.length >= 1, 'activateTurnSwarm must emit immediately')
    assert.equal(watcher2.hasTurnActivity(), true)
    const settled2 = watcher2.stopAndReadFinal('completed')
    assert.ok(settled2)
    const workerMember2 = settled2.members.find((m) => m.name === 'parser')
    assert.ok(workerMember2)
    assert.equal(workerMember2.toolCalls, stepCount)
    assert.equal(workerMember2.inputTokens, stepCount * 100)
    assert.equal(workerMember2.outputTokens, stepCount * 25)

    // 3. Genuine board mutation on the >256KB fixture wakes the dormant watcher and
    // preserves full terminal telemetry drain.
    const emittedMutated: SwarmSnapshot[] = []
    const watcher3 = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      activityThrottleMs: 0,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emittedMutated.push(snap),
    })
    watcher3.start()
    assert.equal(emittedMutated.length, 0)
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'coordinator',
        text: '@parser resume',
      })}\n`,
      'utf8',
    )
    watcher3.kick()
    assert.equal(emittedMutated.length, 1)
    assert.equal(emittedMutated[0]!.totalPosts, 3)
    assert.equal(watcher3.hasTurnActivity(), true)
    const settled3 = watcher3.stopAndReadFinal('completed')
    assert.ok(settled3)
    const workerMember3 = settled3.members.find((m) => m.name === 'parser')
    assert.equal(workerMember3?.toolCalls, stepCount)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-852 P0-1: native CLI 1.5.8 vs Remote status semantics, SYSTEM_MESSAGE & [swarm_wait, post_message], object workspace sanitization, >120 posts aggregation, and cacheRead/thinking telemetry', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-852-'))
  try {
    // 1. Native CLI 1.5.8 roster: sleeping members have phase=RUNNING + wake_mode=mentions/all -> waiting;
    //    active worker has wake_mode=working -> working.
    const swarmDir = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm')
    const coordLogs = path.join(brainDir, COORD_CONV, '.system_generated', 'logs')
    const workerLogs = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs')
    const verifierLogs = path.join(brainDir, VERIFIER_CONV, '.system_generated', 'logs')
    await mkdir(swarmDir, { recursive: true })
    await mkdir(coordLogs, { recursive: true })
    await mkdir(workerLogs, { recursive: true })
    await mkdir(verifierLogs, { recursive: true })

    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'CLI 1.5.8 原生蜂群',
        members: {
          coordinator: {
            conversation_id: COORD_CONV,
            role: 'coordinator',
            desired_state: 'RUNNING',
            applied_model: 'gemini-4-neon-high',
            workspace_mode: 'inherit',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 150,
            last_nudged_seq: 150,
            killed: false,
          },
          parser: {
            conversation_id: WORKER_CONV,
            role: 'worker',
            desired_state: 'RUNNING',
            workspace_mode: 'share',
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 149,
            last_nudged_seq: 149,
            killed: false,
          },
          verifier: {
            conversation_id: VERIFIER_CONV,
            role: 'verifier',
            desired_state: 'RUNNING',
            workspace_mode: 'inherit',
            phase: 'RUNNING',
            wake_mode: 'all',
            last_read_seq: 150,
            last_nudged_seq: 150,
            killed: false,
          },
        },
      }),
    )

    // Coordinator called [swarm_wait, post_message] (swarm_wait NOT last) followed by native GENERIC DONE (no tool_name)
    await writeFile(
      path.join(coordLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({
          step_index: 10,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 4000,
          cache_read_tokens: 95_000,
          output_tokens: 500,
          thinking_tokens: 1_200,
          tool_calls: [
            { name: 'swarm_wait', args: { since: '149' } },
            { name: 'post_message', args: { text: '@parser 请继续' } },
          ],
          created_at: '2026-11-22T13:00:00Z',
        }),
        JSON.stringify({
          step_index: 11,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Waiting for a message...',
          created_at: '2026-11-22T13:00:01Z',
        }),
        JSON.stringify({
          step_index: 12,
          type: 'GENERIC',
          status: 'DONE',
          content: '{"status":"posted","seq":150}',
          created_at: '2026-11-22T13:00:02Z',
        }),
      ].join('\n')}\n`,
    )

    // Native worker had an old ERROR, then woke on SYSTEM_MESSAGE (no USER_INPUT)
    await writeFile(
      path.join(workerLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 0, type: 'ERROR_MESSAGE', status: 'ERROR', content: 'old transient error' }),
        JSON.stringify({
          step_index: 1,
          type: 'SYSTEM_MESSAGE',
          status: 'DONE',
          content: '[swarm] new board message #150',
          created_at: '2026-11-22T13:01:00Z',
        }),
      ].join('\n')}\n`,
    )

    // Verifier transcript carries usage.cache_read_tokens + usage.thoughts_tokens
    await writeFile(
      path.join(verifierLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE' }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          usage: { input_tokens: 1000, output_tokens: 200, cache_read_tokens: 33_000, thoughts_tokens: 850 },
          tool_calls: [],
        }),
      ].join('\n')}\n`,
    )

    // 150 posts (> SWARM_MAX_POSTS=120): verifier posted only at #5 in #audit, remaining 149 in main
    const boardLines: string[] = []
    for (let seq = 1; seq <= 150; seq += 1) {
      if (seq === 5) {
        boardLines.push(JSON.stringify({ seq, agent: 'verifier', channel: 'audit', text: '早期审计结果' }))
      } else {
        boardLines.push(JSON.stringify({ seq, agent: seq % 2 === 0 ? 'parser' : 'coordinator', channel: 'main', text: `msg #${seq}` }))
      }
    }
    await writeFile(path.join(swarmDir, 'board.jsonl'), `${boardLines.join('\n')}\n`)

    const cache = new IncrementalTranscriptTelemetryCache()
    const snap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 1,
      telemetryCache: cache,
      drainTelemetry: true,
    })
    assert.ok(snap)
    assert.equal(snap.totalPosts, 150)
    assert.equal(snap.posts.length, 120)
    assert.equal(snap.truncatedPosts, 30)

    const coord = snap.members.find((m) => m.name === 'coordinator')!
    assert.equal(coord.status, 'waiting', 'native CLI phase=RUNNING + wake_mode=mentions must be waiting')
    assert.equal(coord.activity, '等待讨论板消息', '[swarm_wait, post_message] + GENERIC DONE must parse as waiting for board')
    assert.equal(coord.workspace, 'inherit')
    assert.equal(coord.cacheReadTokens, 95_000)
    assert.equal(coord.thinkingTokens, 1_200)

    const parser = snap.members.find((m) => m.name === 'parser')!
    assert.equal(parser.status, 'working', 'native CLI wake_mode=working must stay working')
    assert.equal(parser.activity, '启动处理中…', 'SYSTEM_MESSAGE turn boundary must show startup activity and clear prior ERROR')
    assert.equal(Boolean(parser.failed), false)
    assert.equal(parser.workspace, 'share')

    const verifier = snap.members.find((m) => m.name === 'verifier')!
    assert.equal(verifier.status, 'waiting', 'native CLI phase=RUNNING + wake_mode=all must be waiting')
    assert.equal(verifier.lastPostSeq, 5, 'full-board aggregation must retain lastPostSeq from before the 120-post tail')
    assert.equal(verifier.cacheReadTokens, 33_000)
    assert.equal(verifier.thinkingTokens, 850)

    const auditCh = snap.channels.find((c) => c.name === 'audit')
    assert.equal(auditCh?.postCount, 1, 'full-board channel postCount must include posts outside the 120-post tail')
    const mainCh = snap.channels.find((c) => c.name === 'main')
    assert.equal(mainCh?.postCount, 149)

    // 2. RemoteSwarm roster with explicit runtime='remote' + object workspace { mode, branch, path }
    const remoteSwarmDir = path.join(brainDir, OTHER_CONV, '.system_generated', 'swarm')
    await mkdir(remoteSwarmDir, { recursive: true })
    await writeFile(
      path.join(remoteSwarmDir, 'members.json'),
      JSON.stringify({
        title: 'Remote 蜂群',
        runtime: 'remote',
        members: {
          coordinator: {
            conversation_id: OTHER_CONV,
            role: 'coordinator',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
            workspace: { mode: 'inherit' },
          },
          'wt-worker': {
            conversation_id: WORKER_CONV,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
            workspace: {
              mode: 'share',
              branch: 'oc-swarm/wt-worker',
              path: '/home/agent/.openclaude/workspace/repo/.oc-swarm-worktrees/abc123/wt-worker',
            },
          },
          'abs-worker': {
            conversation_id: VERIFIER_CONV,
            role: 'worker',
            phase: 'WAITING',
            wake_mode: 'mentions',
            killed: false,
            workspace: {
              mode: 'branch',
              branch: 'feat/isolated',
              path: '/Users/alice/private/secret-repo/worktree-1',
            },
          },
        },
      }),
    )
    const remoteSnap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: OTHER_CONV,
      phase: 'running',
      revision: 1,
    })
    assert.ok(remoteSnap)
    const wt = remoteSnap.members.find((m) => m.name === 'wt-worker')!
    assert.equal(wt.status, 'working', 'RemoteSwarm phase=RUNNING must remain working even with wake_mode=mentions')
    assert.equal(wt.workspace, 'share')
    assert.equal(wt.workspaceBranch, 'oc-swarm/wt-worker')
    assert.equal(wt.workspacePath, '.oc-swarm-worktrees/abc123/wt-worker')
    assert.ok(!wt.workspacePath?.includes('/home/agent'))

    const abs = remoteSnap.members.find((m) => m.name === 'abs-worker')!
    assert.equal(abs.status, 'waiting')
    assert.equal(abs.workspace, 'branch')
    assert.equal(abs.workspaceBranch, 'feat/isolated')
    assert.equal(abs.workspacePath, '…/secret-repo/worktree-1')
    assert.ok(!abs.workspacePath?.includes('/Users/alice'))
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('W3 hot-path: caches resolved realRoot across reads and runs interval polls asynchronously with stop fencing', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-w3-async-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    resetSwarmRealRootCache()

    // Multiple reads under the same brainDir resolve realRoot only ONCE
    for (let i = 0; i < 3; i += 1) {
      const snap = readAntigravitySwarmSnapshot({
        brainDir,
        conversationId: COORD_CONV,
        phase: 'running',
        revision: i + 1,
      })
      assert.ok(snap)
      assert.equal(snap.totalPosts, 2)
    }
    assert.equal(getSwarmRealRootResolveCount(), 1, 'realRoot must be cached for unchanged brainDir inode')

    // High-frequency interval polling runs asynchronously and emits new board posts without manual kick()
    const emitted: SwarmSnapshot[] = []
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 25,
      activityThrottleMs: 0,
      onSnapshot: (snap) => emitted.push(snap),
    })
    watcher.start()
    assert.equal(emitted.length, 1)

    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'parser',
        channel: 'parser',
        text: '异步轮询捕获第 3 条消息',
      })}\n`,
    )

    const deadline = Date.now() + 1_000
    while (emitted.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(emitted.length, 2, 'async interval poll must detect and emit new post')
    assert.equal(emitted[1]!.totalPosts, 3)

    // After stop(), subsequent disk writes must never trigger late async emissions
    watcher.stop()
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 4,
        agent: 'parser',
        channel: 'parser',
        text: 'stop 后不应再发射',
      })}\n`,
    )
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(emitted.length, 2, 'stopped watcher must not emit after stop()')
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('W3 auditor R1 regressions: telemetry sync/async fence (no double count), dormant terminal capture, and strictly monotonic revisions', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-w3-r1-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    const transcriptPath = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')

    // 1. P1 #4: Concurrent scanAsync() + sync scan() must never double-count the same 7-token line
    await writeFile(
      transcriptPath,
      `${JSON.stringify({ type: 'ASSISTANT', created_at: '2026-11-23T10:00:00Z', usage: { input_tokens: 7 } })}\n`,
    )
    const cache = new IncrementalTranscriptTelemetryCache()
    const asyncPromise = cache.scanAsync(brainDir, WORKER_CONV)
    const syncSnap = cache.scan(brainDir, WORKER_CONV)
    const asyncSnap = await asyncPromise
    assert.equal(syncSnap?.inputTokens, 7)
    assert.equal(asyncSnap?.inputTokens, 7)
    // Append 3 more tokens and drain -> total must be exact 10, never 14
    await writeFile(
      transcriptPath,
      `${readFileSync(transcriptPath, 'utf8')}${JSON.stringify({ type: 'ASSISTANT', created_at: '2026-11-23T10:00:01Z', usage: { input_tokens: 3 } })}\n`,
    )
    const finalTel = cache.scan(brainDir, WORKER_CONV, { drainAll: true })
    assert.equal(finalTel?.inputTokens, 10, 'sync+async concurrent scan must yield exact 10 tokens')

    // 2. P1 #5: Dormant resumed session whose board mutates before async poll finishes must still persist in stopAndReadFinal
    const dormantWatcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000, // won't fire before stopAndReadFinal
      seedBaselineOnStart: true,
      onSnapshot: () => {},
    })
    dormantWatcher.start()
    assert.equal(dormantWatcher.hasTurnActivity(), false)
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 3,
        agent: 'parser',
        channel: 'parser',
        text: '恢复会话中的成员新帖子',
      })}\n`,
    )
    const terminal = dormantWatcher.stopAndReadFinal('completed')
    assert.ok(terminal, 'stopAndReadFinal must synchronously detect board mutation even if async poll had not run')
    assert.equal(terminal.phase, 'completed')
    assert.equal(terminal.totalPosts, 3)

    // 3. P1 #6: Throttled activity timer + async poll never reuse the same revision
    const revs: number[] = []
    let fakeNow = 10_000
    const revWatcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 20,
      activityThrottleMs: 30,
      now: () => fakeNow,
      onSnapshot: (s) => revs.push(s.revision),
    })
    revWatcher.start()
    // Activity-only change scheduled on throttleTimer
    fakeNow += 5
    await writeFile(
      transcriptPath,
      `${readFileSync(transcriptPath, 'utf8')}${JSON.stringify({ type: 'ASSISTANT', created_at: '2026-11-23T10:00:02Z', usage: { input_tokens: 1 } })}\n`,
    )
    revWatcher.kick()
    // Structural change right as throttleTimer fires
    fakeNow += 40
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${readFileSync(path.join(swarmDir, 'board.jsonl'), 'utf8')}${JSON.stringify({
        seq: 4,
        agent: 'parser',
        channel: 'parser',
        text: '版本严格递增',
      })}\n`,
    )
    await new Promise((r) => setTimeout(r, 90))
    revWatcher.stop()
    assert.ok(revs.length >= 2)
    for (let i = 1; i < revs.length; i += 1) {
      assert.ok(revs[i]! > revs[i - 1]!, `revisions must be strictly monotonic: ${JSON.stringify(revs)}`)
    }
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-887: >64KB transcript step, mid-turn GENERIC status, native string workspace, >2MB board totalPosts, and turnWorkerUsageDelta', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-887-watcher-'))
  try {
    const { swarmDir } = await writeSwarmFixture(brainDir)
    // Native CLI writes `workspace` as a path string + `workspace_mode`
    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'OCV5-887 验证',
        members: {
          coordinator: { conversation_id: COORD_CONV, role: 'coordinator', killed: false },
          parser: {
            conversation_id: WORKER_CONV,
            role: 'worker',
            killed: false,
            workspace: '/repo/.worktrees/parser',
            workspace_mode: 'branch',
          },
        },
      }),
    )

    // 1. Mid-turn truncated GENERIC step (without planner DONE in tail) stays working instead of false waiting
    const midTurnTail = parseMemberTranscriptTail(
      `${JSON.stringify({ step_index: 7, type: 'GENERIC', status: 'DONE', created_at: '2026-11-24T01:00:00Z' })}\n`,
    )
    assert.equal(midTurnTail.status, 'working')
    assert.equal(midTurnTail.stepCount, 8)

    // 2. >64KB (~120KB) single-line JSONL step in transcript.jsonl is read intact via adaptive 2MB tail
    const workerTranscript = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')
    const hugeOutput = 'X'.repeat(120 * 1024)
    await writeFile(
      workerTranscript,
      `${[
        JSON.stringify({
          step_index: 0,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: '2026-11-24T01:00:00.000Z',
          usage: { input_tokens: 500, output_tokens: 100 },
        }),
        JSON.stringify({
          step_index: 12,
          type: 'ERROR_MESSAGE',
          status: 'ERROR',
          content: `fatal crash after big tool output: ${hugeOutput}`,
          created_at: '2026-11-24T02:00:10.000Z',
          usage: { input_tokens: 3000, output_tokens: 700, cache_read_input_tokens: 200 },
        }),
      ].join('\n')}\n`,
    )

    // 3. >2MB board.jsonl preserves monotonic totalPosts from headSeq
    const filler = '讨论板正文填充'.repeat(300)
    const boardLines: string[] = []
    let bytes = 0
    let seq = 1
    while (bytes < 2.2 * 1024 * 1024) {
      const line = `${JSON.stringify({ seq, agent: 'parser', channel: 'main', text: filler })}\n`
      boardLines.push(line)
      bytes += Buffer.byteLength(line, 'utf8')
      seq += 1
    }
    const expectedTotalPosts = seq - 1
    await writeFile(path.join(swarmDir, 'board.jsonl'), boardLines.join(''))

    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      seedBaselineOnStart: true,
      now: () => Date.parse('2026-11-24T02:00:01.000Z'),
      onSnapshot: () => {},
    })
    watcher.start()
    watcher.activateTurnSwarm()
    const finalSnap = watcher.stopAndReadFinal('completed')
    assert.ok(finalSnap)
    assert.equal(finalSnap.totalPosts, expectedTotalPosts)
    const parserMember = finalSnap.members.find((m) => m.name === 'parser')
    assert.ok(parserMember)
    assert.equal(parserMember.stepCount, 13, '120KB line must not reset stepCount to 0')
    assert.equal(parserMember.failed, true)
    assert.equal(parserMember.workspace, 'branch')
    assert.ok(parserMember.workspacePath?.endsWith('parser'))

    // Only step_index 12 fell inside turn window (>= 02:00:00Z), excluding prior-turn step_index 0 (01:00:00Z)!
    const delta = watcher.turnWorkerUsageDelta()
    assert.deepEqual(delta, { inputTokens: 3000, outputTokens: 700, cacheReadTokens: 200, thinkingTokens: 0 })
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-887 P2-05: bounded tail reads landing exactly on a line boundary preserve the first complete line (sync & async)', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-p2-05-tail-'))
  try {
    const logDir = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs')
    await mkdir(logDir, { recursive: true })
    const rel = [WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl'] as const

    // 1. Primary tail window: startOffset > 0 lands right after '\n' (exact start of line2)
    const line1 = `${JSON.stringify({ step_index: 1, tag: 'head', pad: 'A'.repeat(40) })}\n`
    const line2 = `${JSON.stringify({ step_index: 2, tag: 'boundary-first-line' })}\n`
    const line3 = `${JSON.stringify({ step_index: 3, tag: 'tail-last-line' })}\n`
    await writeFile(path.join(logDir, 'transcript.jsonl'), line1 + line2 + line3, 'utf8')

    const exactTailBytes = Buffer.byteLength(line2 + line3, 'utf8')
    const syncExact = readBoundedFileWithinRoot(brainDir, rel, exactTailBytes)
    const asyncExact = await readBoundedFileWithinRootAsync(brainDir, rel, exactTailBytes)
    assert.equal(syncExact, line2 + line3, 'sync tail landing on line start must preserve first complete line')
    assert.equal(asyncExact, line2 + line3, 'async tail landing on line start must preserve first complete line')

    // 2. Single complete tail line equal to exact maxBytes (previously returned '' by slicing past its trailing '\n')
    const exactSingleLineBytes = Buffer.byteLength(line3, 'utf8')
    const syncSingle = readBoundedFileWithinRoot(brainDir, rel, exactSingleLineBytes)
    const asyncSingle = await readBoundedFileWithinRootAsync(brainDir, rel, exactSingleLineBytes)
    assert.equal(syncSingle, line3, 'sync single-line exact tail must not drop the only line')
    assert.equal(asyncSingle, line3, 'async single-line exact tail must not drop the only line')

    // 3. Mid-line startOffset still drops the partial leading fragment cleanly
    const midLineBytes = exactTailBytes - 5
    const syncMid = readBoundedFileWithinRoot(brainDir, rel, midLineBytes)
    const asyncMid = await readBoundedFileWithinRootAsync(brainDir, rel, midLineBytes)
    assert.equal(syncMid, line3, 'sync mid-line slice must still drop partial leading line')
    assert.equal(asyncMid, line3, 'async mid-line slice must still drop partial leading line')

    // 4. Adaptive widerStart landing exactly on a line boundary preserves that single large line
    const hugeLine = `${JSON.stringify({ step_index: 9, tag: 'huge-exact', body: 'B'.repeat(200) })}\n`
    const prefixLine = `${JSON.stringify({ step_index: 8, tag: 'prefix' })}\n`
    await writeFile(path.join(logDir, 'transcript.jsonl'), prefixLine + hugeLine, 'utf8')
    const hugeBytes = Buffer.byteLength(hugeLine, 'utf8')
    const syncWider = readBoundedFileWithinRoot(brainDir, rel, 64, { maxAdaptiveBytes: hugeBytes })
    const asyncWider = await readBoundedFileWithinRootAsync(brainDir, rel, 64, { maxAdaptiveBytes: hugeBytes })
    assert.equal(syncWider, hugeLine, 'sync widerStart landing on line boundary must preserve line')
    assert.equal(asyncWider, hugeLine, 'async widerStart landing on line boundary must preserve line')
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-932 Defect #1A: native resolveActiveMemberStatus trusts transcript over stale wake_mode and falls back to wake_mode only when transcript is absent', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-932-1a-'))
  try {
    const swarmDir = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm')
    const activeMentionsLogs = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs')
    const parkedWorkingLogs = path.join(brainDir, VERIFIER_CONV, '.system_generated', 'logs')
    await mkdir(swarmDir, { recursive: true })
    await mkdir(activeMentionsLogs, { recursive: true })
    await mkdir(parkedWorkingLogs, { recursive: true })

    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'OCV5-932 状态真值',
        members: {
          coordinator: {
            conversation_id: COORD_CONV,
            role: 'coordinator',
            desired_state: 'RUNNING',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 1,
            killed: false,
          },
          'bg-woken': {
            conversation_id: WORKER_CONV,
            role: 'worker',
            desired_state: 'RUNNING',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 1,
            killed: false,
          },
          'rung-parked': {
            conversation_id: VERIFIER_CONV,
            role: 'verifier',
            desired_state: 'RUNNING',
            phase: 'RUNNING',
            wake_mode: 'working',
            last_read_seq: 1,
            killed: false,
          },
          'no-tx-anything': {
            conversation_id: OTHER_CONV,
            role: 'worker',
            desired_state: 'RUNNING',
            phase: 'RUNNING',
            wake_mode: 'anything',
            last_read_seq: 1,
            killed: false,
          },
        },
      }),
    )

    // bg-woken has wake_mode='mentions', yet its transcript is actively thinking (PLANNER_RESPONSE RUNNING)
    await writeFile(
      path.join(activeMentionsLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[swarm] #1' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'RUNNING' }),
      ].join('\n')}\n`,
    )
    // rung-parked has wake_mode='working', yet its transcript ended cleanly (PLANNER_RESPONSE DONE tool_calls: [])
    await writeFile(
      path.join(parkedWorkingLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 0, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[swarm] #1' }),
        JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
      ].join('\n')}\n`,
    )

    const snap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 1,
      now: 10_000,
    })
    assert.ok(snap)

    const bgWoken = snap.members.find((m) => m.name === 'bg-woken')!
    assert.equal(bgWoken.status, 'working', 'active transcript must override stale wake_mode=mentions')
    assert.equal(bgWoken.activity, '思考与规划中…')
    assert.notEqual(bgWoken.waitingOnBoard, true)

    const rungParked = snap.members.find((m) => m.name === 'rung-parked')!
    assert.equal(rungParked.status, 'waiting', 'completed transcript must override stale wake_mode=working')
    assert.equal(rungParked.activity, '已完成本轮思考')
    assert.equal(rungParked.waitingOnBoard, true)

    // No transcript on disk -> falls back cleanly to wake_mode ('mentions' / 'anything' -> waiting)
    const coord = snap.members.find((m) => m.name === 'coordinator')!
    assert.equal(coord.status, 'waiting', 'missing transcript falls back to wake_mode=mentions -> waiting')
    const noTxAnything = snap.members.find((m) => m.name === 'no-tx-anything')!
    assert.equal(noTxAnything.status, 'waiting', 'missing transcript falls back to wake_mode=anything -> waiting')
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-932 Defect #1B: mid-turn SYSTEM_MESSAGE and cross-turn background task lifecycle (T2 four-quadrant matrix)', () => {
  const taskId1 = `${WORKER_CONV}/task-713`
  const taskId2 = `${WORKER_CONV}/task-714`

  // 1. Mid-turn efficiency Reminder SYSTEM_MESSAGE does NOT truncate turnStart or hide unfinished non-board tool
  const midTurnReminder = `${[
    JSON.stringify({
      step_index: 10,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm test' } }],
    }),
    JSON.stringify({
      step_index: 11,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>',
    }),
  ].join('\n')}\n`
  const parsedReminder = parseMemberTranscriptTail(midTurnReminder)
  assert.equal(parsedReminder.status, 'working')
  assert.equal(parsedReminder.hasActiveNonWaitTool, true)
  assert.equal(parsedReminder.waitingOnBoard, false)
  assert.equal(parsedReminder.activity, '运行命令')

  // 2. Real b1-integrator background task lifecycle across Reminder, post_message, turn-end reply, still-running, manage_task RUNNING, and finish
  const bgStartSteps = [
    JSON.stringify({
      step_index: 20,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run test:all' } }],
    }),
    JSON.stringify({
      step_index: 21,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Created At: 2026-11-28T16:00:00+08:00\nTool is running as a background task with task id: ${taskId1}\nTask Description: full suite`,
    }),
    JSON.stringify({
      step_index: 22,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>',
    }),
    JSON.stringify({
      step_index: 23,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'post_message', args: { text: '[progress] 正在运行全量单测' } }],
    }),
    JSON.stringify({ step_index: 24, type: 'GENERIC', status: 'DONE', content: '{"seq":50}' }),
    JSON.stringify({ step_index: 25, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedAcrossTurnEnd = parseMemberTranscriptTail(`${bgStartSteps.join('\n')}\n`)
  assert.equal(parsedAcrossTurnEnd.status, 'working')
  assert.equal(parsedAcrossTurnEnd.waitingOnBoard, false)
  assert.equal(parsedAcrossTurnEnd.hasActiveNonWaitTool, true)
  assert.equal(parsedAcrossTurnEnd.activity, '后台运行命令')

  // Still-running notification + manage_task Status: RUNNING + another turn-end reply -> MUST STAY WORKING!
  const bgStillRunningSteps = [
    ...bgStartSteps,
    JSON.stringify({
      step_index: 26,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-28T08:07:00Z sender=${taskId1} priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 420s:\n0 failed, 12 passed so far\n</SYSTEM_MESSAGE>`,
    }),
    JSON.stringify({
      step_index: 27,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'manage_task', args: { Action: 'status', TaskId: taskId1 } }],
    }),
    JSON.stringify({
      step_index: 28,
      type: 'GENERIC',
      status: 'DONE',
      content: `Created At: 2026-11-28T16:07:02+08:00\nCompleted At: 2026-11-28T16:07:02+08:00\nTask: ${taskId1}\nStatus: RUNNING\nElapsed: 422s`,
    }),
    JSON.stringify({ step_index: 29, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedStillRunning = parseMemberTranscriptTail(`${bgStillRunningSteps.join('\n')}\n`)
  assert.equal(parsedStillRunning.status, 'working')
  assert.equal(parsedStillRunning.waitingOnBoard, false)
  assert.equal(parsedStillRunning.hasActiveNonWaitTool, true)
  assert.equal(parsedStillRunning.activity, '后台运行命令')

  // Completion notification arrives -> retires task-713, wakes member as working ('启动处理中…') until next planner settles
  const bgFinishedWake = [
    ...bgStillRunningSteps,
    JSON.stringify({
      step_index: 30,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-28T08:10:00Z sender=${taskId1} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskId1}" finished with result:\nCommand exited with code 0.\nBackground command is still running test passed\n</SYSTEM_MESSAGE>`,
    }),
  ]
  const parsedFinishedWake = parseMemberTranscriptTail(`${bgFinishedWake.join('\n')}\n`)
  assert.equal(parsedFinishedWake.status, 'working')
  assert.equal(parsedFinishedWake.activity, '启动处理中…')
  assert.notEqual(parsedFinishedWake.hasActiveNonWaitTool, true)

  // Member finishes post-completion turn -> cleanly transitions to waiting!
  const bgFinishedSettled = [
    ...bgFinishedWake,
    JSON.stringify({ step_index: 31, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedSettled = parseMemberTranscriptTail(`${bgFinishedSettled.join('\n')}\n`)
  assert.equal(parsedSettled.status, 'waiting')
  assert.equal(parsedSettled.waitingOnBoard, true)
  assert.notEqual(parsedSettled.hasActiveNonWaitTool, true)

  // 3. T2 Quadrant 2: Two concurrent background tasks -> stays working until BOTH finish
  const twoTasksOneDone = [
    JSON.stringify({
      step_index: 0,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'run_command' }, { name: 'run_command' }],
    }),
    JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${taskId1}`,
    }),
    JSON.stringify({
      step_index: 2,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${taskId2}`,
    }),
    JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
    JSON.stringify({
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `Task id "${taskId1}" finished with result: ok`,
    }),
    JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedOneRemaining = parseMemberTranscriptTail(`${twoTasksOneDone.join('\n')}\n`)
  assert.equal(parsedOneRemaining.status, 'working', 'must stay working while task-714 is still running')
  assert.equal(parsedOneRemaining.hasActiveNonWaitTool, true)

  const bothTasksDone = [
    ...twoTasksOneDone,
    JSON.stringify({
      step_index: 6,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `Task id "${taskId2}" finished with result: ok`,
    }),
    JSON.stringify({ step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedBothDone = parseMemberTranscriptTail(`${bothTasksDone.join('\n')}\n`)
  assert.equal(parsedBothDone.status, 'waiting', 'once all concurrent background tasks finish, member parks')
  assert.equal(parsedBothDone.waitingOnBoard, true)

  // 4. T2 Quadrant 3: Bounded tail with orphan finish + out-of-order/duplicate RUNNING/still-running are idempotent
  const outOfOrderAndOrphan = [
    JSON.stringify({
      step_index: 100,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `Task id "${taskId1}" finished with result: ok`,
    }),
    JSON.stringify({
      step_index: 101,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `sender=${taskId1} content=Background command is still running after 60s:`,
    }),
    JSON.stringify({
      step_index: 102,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${taskId1}`,
    }),
    JSON.stringify({ step_index: 103, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedOutOfOrder = parseMemberTranscriptTail(`${outOfOrderAndOrphan.join('\n')}\n`)
  assert.equal(parsedOutOfOrder.status, 'waiting', 'retired taskId must never resurrect on out-of-order RUNNING/still-running')
  assert.equal(parsedOutOfOrder.waitingOnBoard, true)

  // 5. T2 Quadrant 4: Server restart notice and manage_task kill / terminal Status cleanly release tasks
  const serverRestartCleared = [
    ...bgStartSteps,
    JSON.stringify({
      step_index: 26,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: '<SYSTEM_MESSAGE>\nAll your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>',
    }),
    JSON.stringify({ step_index: 27, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedRestart = parseMemberTranscriptTail(`${serverRestartCleared.join('\n')}\n`)
  assert.equal(parsedRestart.status, 'waiting', 'server restart notice must clear all tracked background tasks')
  assert.equal(parsedRestart.waitingOnBoard, true)

  const manageTaskKilled = [
    ...bgStartSteps,
    JSON.stringify({
      step_index: 26,
      type: 'GENERIC',
      status: 'DONE',
      content: `Created At: 2026-11-28T16:12:00+08:00\nTask: ${taskId1}\nStatus: KILLED`,
    }),
    JSON.stringify({ step_index: 27, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  const parsedKilled = parseMemberTranscriptTail(`${manageTaskKilled.join('\n')}\n`)
  assert.equal(parsedKilled.status, 'waiting', 'manage_task Status: KILLED must release tracked background task')
  assert.equal(parsedKilled.waitingOnBoard, true)

  // Explicit manage_task kill confirmation & sender=<taskId> terminal notice also release tracked task
  const killConfirmSteps = [
    ...bgStartSteps,
    JSON.stringify({
      step_index: 26,
      type: 'GENERIC',
      status: 'DONE',
      content: `Created At: 2026-11-28T16:12:00+08:00\nKilled task "${taskId1}".`,
    }),
    JSON.stringify({ step_index: 27, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  assert.equal(parseMemberTranscriptTail(`${killConfirmSteps.join('\n')}\n`).status, 'waiting')

  const senderExitedSteps = [
    ...bgStartSteps,
    JSON.stringify({
      step_index: 26,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `[Message] timestamp=2026-11-28T08:13:00Z sender=${taskId1} priority=MESSAGE_PRIORITY_HIGH content=Background command exited with code 1`,
    }),
    JSON.stringify({ step_index: 27, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }),
  ]
  assert.equal(parseMemberTranscriptTail(`${senderExitedSteps.join('\n')}\n`).status, 'waiting')

  // DoS safety: >64 background tasks stay bounded without throwing
  const floodSteps = Array.from({ length: 80 }, (_, idx) =>
    JSON.stringify({
      step_index: idx,
      type: 'GENERIC',
      status: 'RUNNING',
      content: `Tool is running as a background task with task id: ${WORKER_CONV}/task-${idx + 1}`,
    }),
  )
  floodSteps.push(JSON.stringify({ step_index: 81, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }))
  const parsedFlood = parseMemberTranscriptTail(`${floodSteps.join('\n')}\n`)
  assert.equal(parsedFlood.status, 'working')
  assert.equal(parsedFlood.activity, '后台运行命令')

  // Mixed [read_file, swarm_wait] batch that completed DONE followed by a waking SYSTEM_MESSAGE must mark working
  const mixedBatchThenWoken = [
    JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      tool_calls: [{ name: 'read_file', arguments: { Path: '/tmp/a.ts' } }, { name: 'swarm_wait', arguments: { since: 4 } }],
    }),
    JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'file contents' }),
    JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: 'parked' }),
    JSON.stringify({
      step_index: 4,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: '[Message] sender=system content=[swarm] new board message #8',
    }),
  ]
  const parsedWoken = parseMemberTranscriptTail(`${mixedBatchThenWoken.join('\n')}\n`)
  assert.equal(parsedWoken.status, 'working', 'SYSTEM_MESSAGE waking a member after mixed [read_file, swarm_wait] DONE batch must be working')
})

test('OCV5-932 R1 P1-1..P1-3: >256KiB tail scrollout, >64 live task overflow, duplicate DONE wait batch, and 17-segment SYSTEM_MESSAGE', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-932-r1-'))
  try {
    await writeSwarmFixture(brainDir)
    const swarmDir = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm')
    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'OCV5-932 R1 P1-1',
        members: {
          coordinator: { conversation_id: COORD_CONV, role: 'coordinator', phase: 'RUNNING', wake_mode: 'mentions', last_read_seq: 1, killed: false },
          parser: { conversation_id: WORKER_CONV, role: 'worker', phase: 'RUNNING', wake_mode: 'mentions', last_read_seq: 1, killed: false },
        },
      }),
    )
    const workerTranscript = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl')
    const task71 = `${WORKER_CONV}/task-71`
    const fillerPayload = 'x'.repeat(4096)
    const largeLines: string[] = [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'run long job' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'long' } }] }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'RUNNING', content: `Created At: 2026-11-28T16:00:00+08:00\nTool is running as a background task with task id: ${task71}\nTask Description: long` }),
    ]
    let stepIdx = 4
    for (let i = 0; i < 70; i += 1) {
      largeLines.push(JSON.stringify({ step_index: stepIdx++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: `/tmp/f${i}.ts` } }] }))
      largeLines.push(JSON.stringify({ step_index: stepIdx++, type: 'GENERIC', status: 'DONE', content: fillerPayload }))
    }
    largeLines.push(JSON.stringify({ step_index: stepIdx++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'waiting on task-71' }))
    const largeText = `${largeLines.join('\n')}\n`
    assert.ok(Buffer.byteLength(largeText, 'utf8') > 280 * 1024, 'fixture must exceed 256 KiB tail window')
    await writeFile(workerTranscript, largeText)

    // P1-1a: With real IncrementalTranscriptTelemetryCache, task-71 stays tracked past 256 KiB tail scrollout
    const cache = new IncrementalTranscriptTelemetryCache()
    let snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 1, telemetryCache: cache })!
    // Drain full file across ticks (simulating real watcher catchup)
    for (let rev = 2; rev <= 5 && cache.hasAnyBacklog(); rev += 1) {
      snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: rev, telemetryCache: cache })!
    }
    const workerActive = snap.members.find((m) => m.name === 'parser')!
    assert.equal(workerActive.status, 'working', 'P1-1: unfinished task-71 outside 256 KiB tail must remain working with telemetryCache')
    assert.equal(workerActive.waitingOnBoard, false)

    // P1-1b: Stateless truncated read without telemetryCache marks telemetryPartial=true so SwarmStallMonitor refuses auto-kill
    const statelessSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 6 })!
    const statelessWorker = statelessSnap.members.find((m) => m.name === 'parser')!
    assert.equal(statelessWorker.telemetryPartial, true, 'P1-1: truncated tail without telemetryCache must mark telemetryPartial=true')
    let statelessExhausted = 0
    const { SwarmStallMonitor } = await import('../engine/swarmStallMonitor.js')
    const guardMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000,
      retryCooldownMs: 1_000,
      exhaustedGraceMs: 1_000,
      maxAlerts: 1,
      onStallExhausted: () => { statelessExhausted += 1 },
    })
    guardMon.evaluate(statelessSnap, 1_000)
    guardMon.evaluate({ ...statelessSnap, revision: 7 }, 3_000)
    guardMon.evaluate({ ...statelessSnap, revision: 8 }, 5_000)
    assert.equal(statelessExhausted, 0, 'P1-1: incomplete transcript evidence must block onStallExhausted')
    assert.equal(guardMon.isStallSuppressedAllParked(), false)

    // P1-1c: Positive control — once task-71 genuinely finishes, worker becomes waiting & deadlock reclaim resumes
    const finishedLine = JSON.stringify({
      step_index: stepIdx++,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `[Message] timestamp=2026-11-28T08:15:00Z sender=${task71} priority=MESSAGE_PRIORITY_HIGH content=Task id "${task71}" finished with result: ok`,
    })
    const finalReplyLine = JSON.stringify({ step_index: stepIdx++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'done' })
    await writeFile(workerTranscript, `${largeText}${finishedLine}\n${finalReplyLine}\n`)
    const settledSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 10, telemetryCache: cache, drainTelemetry: true })!
    const settledWorker = settledSnap.members.find((m) => m.name === 'parser')!
    assert.equal(settledWorker.status, 'waiting', 'P1-1 positive control: finished task-71 must restore waiting')
    assert.equal(settledWorker.telemetryPartial, undefined)
    let resumedExhausted = 0
    const resumeMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000,
      retryCooldownMs: 1_000,
      exhaustedGraceMs: 1_000,
      maxAlerts: 1,
      onStallExhausted: () => { resumedExhausted += 1 },
    })
    resumeMon.evaluate(settledSnap, 1_000)
    resumeMon.evaluate({ ...settledSnap, revision: 11 }, 3_000)
    resumeMon.evaluate({ ...settledSnap, revision: 12 }, 5_000)
    assert.equal(resumedExhausted, 1, 'P1-1 positive control: genuine deadlock reclamation resumes after task completion')

    // P1-1d: Capacity boundary — 65 live tasks started, tasks 2..65 finished -> task-1 STILL alive (never evicted) -> working!
    const capSteps: string[] = []
    for (let i = 1; i <= 65; i += 1) {
      capSteps.push(JSON.stringify({
        step_index: i,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${WORKER_CONV}/task-${i}`,
      }))
    }
    for (let i = 2; i <= 65; i += 1) {
      capSteps.push(JSON.stringify({
        step_index: 100 + i,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `[Message] sender=${WORKER_CONV}/task-${i} content=Task id "${WORKER_CONV}/task-${i}" finished with result: ok`,
      }))
    }
    capSteps.push(JSON.stringify({ step_index: 200, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }))
    const capParsed = parseMemberTranscriptTail(`${capSteps.join('\n')}\n`)
    assert.equal(capParsed.status, 'working', 'P1-1 capacity: finishing tasks 2..65 must NOT lose still-running task-1')
    assert.equal(capParsed.incompleteBgEvidence, true)
    // Server restart clears overflow + all active tasks cleanly
    capSteps.push(JSON.stringify({ step_index: 201, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\nAll your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>' }))
    capSteps.push(JSON.stringify({ step_index: 202, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }))
    assert.equal(parseMemberTranscriptTail(`${capSteps.join('\n')}\n`).status, 'waiting')

    // R2 P1-B: 65 concurrent tasks with IncrementalTranscriptTelemetryCache —
    // finishing tasks 1..64 leaves overflowed task-65 alive (working, 0 reclaims);
    // finishing task-65 WITHOUT server restart proves 0 live tasks -> waiting & reclaimable!
    const cap65Lines: string[] = []
    for (let i = 1; i <= 65; i += 1) {
      cap65Lines.push(JSON.stringify({
        step_index: i,
        type: 'GENERIC',
        status: 'RUNNING',
        content: `Tool is running as a background task with task id: ${WORKER_CONV}/cap65-task-${i}`,
      }))
    }
    for (let i = 1; i <= 64; i += 1) {
      cap65Lines.push(JSON.stringify({
        step_index: 100 + i,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: `[Message] sender=${WORKER_CONV}/cap65-task-${i} content=Task id "${WORKER_CONV}/cap65-task-${i}" finished with result: ok`,
      }))
    }
    cap65Lines.push(JSON.stringify({ step_index: 200, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }))
    const capCache = new IncrementalTranscriptTelemetryCache()
    await writeFile(workerTranscript, `${cap65Lines.join('\n')}\n`)
    const cap64DoneSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 30, telemetryCache: capCache, drainTelemetry: true,
    })!
    const cap64Worker = cap64DoneSnap.members.find((m) => m.name === 'parser')!
    assert.equal(cap64Worker.status, 'working', 'P1-B: overflowed task-65 still running must stay working after 1..64 finish')
    let cap64Reclaimed = 0
    const cap64Mon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { cap64Reclaimed += 1 },
    })
    cap64Mon.evaluate(cap64DoneSnap, 1_000)
    cap64Mon.evaluate({ ...cap64DoneSnap, revision: 31 }, 3_000)
    cap64Mon.evaluate({ ...cap64DoneSnap, revision: 32 }, 5_000)
    assert.equal(cap64Reclaimed, 0, 'P1-B: must NOT reclaim while overflowed task-65 is still running')

    // Now finish task-65 (NO server restart) -> bounded reverse re-verification clears overflow!
    cap65Lines.push(JSON.stringify({
      step_index: 201,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: `[Message] sender=${WORKER_CONV}/cap65-task-65 content=Task id "${WORKER_CONV}/cap65-task-65" finished with result: ok`,
    }))
    cap65Lines.push(JSON.stringify({ step_index: 202, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }))
    await writeFile(workerTranscript, `${cap65Lines.join('\n')}\n`)
    const cap65DoneSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 33, telemetryCache: capCache, drainTelemetry: true,
    })!
    const cap65Worker = cap65DoneSnap.members.find((m) => m.name === 'parser')!
    assert.equal(cap65Worker.status, 'waiting', 'P1-B: finishing all 65 tasks without restart must recover waiting')
    assert.notEqual(cap65Worker.livenessEvidencePartial, true)
    let cap65Reclaimed = 0
    const cap65Mon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { cap65Reclaimed += 1 },
    })
    cap65Mon.evaluate(cap65DoneSnap, 1_000)
    cap65Mon.evaluate({ ...cap65DoneSnap, revision: 34 }, 3_000)
    cap65Mon.evaluate({ ...cap65DoneSnap, revision: 35 }, 5_000)
    assert.equal(cap65Reclaimed, 1, 'P1-B: after all 65 tasks finish, stalled swarm must be reclaimable')

    // R2 P1-C: 2.4 MiB oversized historical line poisons cumulative telemetryPartial=true,
    // blocks reclaim BEFORE restart, but recovers reclaim eligibility AFTER SERVER_RESTART!
    const hugeLine = JSON.stringify({
      step_index: 1,
      type: 'GENERIC',
      status: 'DONE',
      content: 'X'.repeat(2_400_000),
    })
    const postHugeReply = JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] })
    const restartLine = JSON.stringify({
      step_index: 3,
      type: 'SYSTEM_MESSAGE',
      status: 'DONE',
      content: '<SYSTEM_MESSAGE>\nAll your subagents and background tasks have been stopped due to server restart.\n</SYSTEM_MESSAGE>',
    })
    const postRestartReply = JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] })

    const hugeCache = new IncrementalTranscriptTelemetryCache()
    await writeFile(workerTranscript, `${hugeLine}\n${postHugeReply}\n`)
    const preRestartSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 40, telemetryCache: hugeCache, drainTelemetry: true,
    })!
    const preRestartWorker = preRestartSnap.members.find((m) => m.name === 'parser')!
    assert.equal(preRestartWorker.telemetryPartial, true, 'P1-C: oversized line marks historical telemetryPartial=true')
    assert.equal(preRestartWorker.livenessEvidencePartial, true, 'P1-C: unverified gap before restart blocks liveness certainty')
    let preRestartReclaimed = 0
    const preRestartMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { preRestartReclaimed += 1 },
    })
    preRestartMon.evaluate(preRestartSnap, 1_000)
    preRestartMon.evaluate({ ...preRestartSnap, revision: 41 }, 3_000)
    preRestartMon.evaluate({ ...preRestartSnap, revision: 42 }, 5_000)
    assert.equal(preRestartReclaimed, 0, 'P1-C: oversized gap with no server restart must still block reclaim')

    await writeFile(workerTranscript, `${hugeLine}\n${postHugeReply}\n${restartLine}\n${postRestartReply}\n`)
    const postRestartSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 43, telemetryCache: hugeCache, drainTelemetry: true,
    })!
    const postRestartWorker = postRestartSnap.members.find((m) => m.name === 'parser')!
    assert.equal(postRestartWorker.status, 'waiting')
    assert.equal(postRestartWorker.telemetryPartial, true, 'P1-C: historical token subtotal remains honestly partial')
    assert.equal(postRestartWorker.livenessEvidencePartial, false, 'P1-C: post-restart lifecycle evidence is complete')
    let postRestartReclaimed = 0
    const postRestartMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { postRestartReclaimed += 1 },
    })
    postRestartMon.evaluate(postRestartSnap, 1_000)
    postRestartMon.evaluate({ ...postRestartSnap, revision: 44 }, 3_000)
    postRestartMon.evaluate({ ...postRestartSnap, revision: 45 }, 5_000)
    assert.equal(postRestartReclaimed, 1, 'P1-C: clean post-restart phase must restore reclaim eligibility')

    // R2 P1-A (1): Plannerless direct TOOL_CALL ACTIVE (cmd-a + swarm_wait), only swarm_wait DONE,
    // followed by reminder SYSTEM_MESSAGE + next planner swarm_wait -> cmd-a MUST stay active (working)!
    const plannerlessDirect = [
      JSON.stringify({ step_index: 1, type: 'TOOL_CALL', tool_call_id: 'cmd-a', tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: 'npm test' } }),
      JSON.stringify({ step_index: 2, type: 'TOOL_CALL', tool_call_id: 'wait-w', tool_name: 'swarm_wait', status: 'ACTIVE', arguments: { since: 1 } }),
      JSON.stringify({ step_index: 3, type: 'TOOL_RESULT', tool_call_id: 'wait-w', tool_name: 'swarm_wait', status: 'DONE', content: 'parked' }),
      JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>' }),
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] }),
    ]
    await writeFile(workerTranscript, `${plannerlessDirect.join('\n')}\n`)
    const directSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 50,
    })!
    const directWorker = directSnap.members.find((m) => m.name === 'parser')!
    assert.equal(directWorker.status, 'working', 'P1-A: plannerless direct unfinished cmd-a must NOT be cut by reminder SYSTEM_MESSAGE')
    let directReclaimed = 0
    const directMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { directReclaimed += 1 },
    })
    directMon.evaluate(directSnap, 1_000)
    directMon.evaluate({ ...directSnap, revision: 51 }, 3_000)
    directMon.evaluate({ ...directSnap, revision: 52 }, 5_000)
    assert.equal(directReclaimed, 0, 'P1-A: unfinished direct sibling cmd-a must block stall reclamation')

    // R2 P1-A (2): Reverse control — planner emits W, W transitions ACTIVE -> DONE (same id), then waking SYSTEM_MESSAGE -> working ('启动处理中…')!
    const activeToDoneWake = [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'w-1', name: 'swarm_wait', arguments: { since: 1 } }] }),
      JSON.stringify({ step_index: 2, type: 'TOOL_CALL', tool_call_id: 'w-1', tool_name: 'swarm_wait', status: 'ACTIVE', arguments: { since: 1 } }),
      JSON.stringify({ step_index: 3, type: 'TOOL_RESULT', tool_call_id: 'w-1', tool_name: 'swarm_wait', status: 'DONE', content: 'woken' }),
      JSON.stringify({ step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] new board message #9' }),
    ]
    const activeToDoneParsed = parseMemberTranscriptTail(`${activeToDoneWake.join('\n')}\n`)
    assert.equal(activeToDoneParsed.status, 'working', 'P1-A reverse control: same-ID ACTIVE->DONE settles W so wake SYSTEM_MESSAGE starts working turn')
    assert.equal(activeToDoneParsed.activity, '启动处理中…')

    // P1-2: Duplicate DONE for cmdB + anonymous DONE must NOT cut turn at mid-turn SYSTEM_MESSAGE while cmdA is still active
    const dupDoneSteps = [
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { id: 'call-a', name: 'run_command', arguments: { CommandLine: 'cmd-a' } },
          { id: 'call-b', name: 'run_command', arguments: { CommandLine: 'cmd-b' } },
          { id: 'call-w', name: 'swarm_wait', arguments: { since: 1 } },
        ],
      }),
      JSON.stringify({ step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'call-b', tool_name: 'run_command', status: 'DONE', content: 'b done' }),
      JSON.stringify({ step_index: 3, type: 'TOOL_RESULT', tool_call_id: 'call-b', tool_name: 'run_command', status: 'DONE', content: 'b done dup' }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', content: 'parked' }),
      JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>' }),
      JSON.stringify({ step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] }),
    ]
    const dupParsed = parseMemberTranscriptTail(`${dupDoneSteps.join('\n')}\n`)
    assert.equal(dupParsed.status, 'working', 'P1-2: duplicate DONE must NOT cut turn and drop unfinished sibling call-a')
    assert.equal(dupParsed.hasActiveNonWaitTool, true)

    // P1-2 positive control: all 3 calls genuinely DONE -> waking SYSTEM_MESSAGE cleanly starts new working turn
    const allDoneThenWake = [
      dupDoneSteps[0]!,
      JSON.stringify({ step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'call-a', tool_name: 'run_command', status: 'DONE', content: 'a done' }),
      JSON.stringify({ step_index: 3, type: 'TOOL_RESULT', tool_call_id: 'call-b', tool_name: 'run_command', status: 'DONE', content: 'b done' }),
      JSON.stringify({ step_index: 4, type: 'TOOL_RESULT', tool_call_id: 'call-w', tool_name: 'swarm_wait', status: 'DONE', content: 'wait done' }),
      JSON.stringify({ step_index: 5, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] new board message #9' }),
    ]
    const allDoneParsed = parseMemberTranscriptTail(`${allDoneThenWake.join('\n')}\n`)
    assert.equal(allDoneParsed.status, 'working', 'P1-2 positive control: waking SYSTEM_MESSAGE after truly settled wait batch starts working turn')
    assert.equal(allDoneParsed.activity, '启动处理中…')

    // P1-3: 17 task completions batched in a single SYSTEM_MESSAGE must NOT drop the 17th completion
    const batch17Steps: string[] = []
    const batch17Msgs: string[] = []
    for (let i = 1; i <= 17; i += 1) {
      const tid = `${WORKER_CONV}/task-${500 + i}`
      batch17Steps.push(JSON.stringify({ step_index: i, type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${tid}` }))
      batch17Msgs.push(`[Message] timestamp=2026-11-28T08:20:00Z sender=${tid} priority=MESSAGE_PRIORITY_HIGH content=Task id "${tid}" finished with result: ok`)
    }
    batch17Steps.push(JSON.stringify({ step_index: 20, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n${batch17Msgs.join('\n')}\n</SYSTEM_MESSAGE>` }))
    batch17Steps.push(JSON.stringify({ step_index: 21, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [] }))
    const batch17Parsed = parseMemberTranscriptTail(`${batch17Steps.join('\n')}\n`)
    assert.equal(batch17Parsed.status, 'waiting', 'P1-3: all 17 batched finish notifications must be folded without dropping #17')
    assert.equal(batch17Parsed.waitingOnBoard, true)

    // Steward Blocker #1: Empty or unparseable tail MUST still merge incremental bg-task evidence
    // (preserving working for active tasks and livenessEvidencePartial=true to block onStallExhausted)
    const emptyTailActive = parseMemberTranscriptTail('', {
      incBgTasks: { activeIds: [`${WORKER_CONV}/task-901`], retiredIds: [], overflowed: false, sawServerRestart: false, evidenceIncomplete: true },
    })
    assert.equal(emptyTailActive.status, 'working', 'empty tail must preserve incremental active bg task')
    assert.equal(emptyTailActive.incompleteBgEvidence, true)
    const unparseableTailIncomplete = parseMemberTranscriptTail('{broken json\n', {
      incBgTasks: { activeIds: [], retiredIds: [], overflowed: false, sawServerRestart: false, evidenceIncomplete: true },
      tailTruncated: true,
    })
    assert.equal(unparseableTailIncomplete.incompleteBgEvidence, true, 'unparseable tail must preserve incompleteBgEvidence')
    // Verify through full readAntigravitySwarmSnapshot + SwarmStallMonitor (oversized trailing unparseable chunk -> empty tail -> 0 reclaims)
    await writeFile(workerTranscript, `${'x'.repeat(2_300_000)}`)
    const emptyTailCache = new IncrementalTranscriptTelemetryCache()
    const emptyTailSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 60, telemetryCache: emptyTailCache, drainTelemetry: true,
    })!
    const emptyTailWorker = emptyTailSnap.members.find((m) => m.name === 'parser')!
    assert.equal(emptyTailWorker.livenessEvidencePartial, true, 'unparseable/empty tail with incomplete inc evidence must NOT flip livenessEvidencePartial to false')
    let emptyTailReclaimed = 0
    const emptyTailMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { emptyTailReclaimed += 1 },
    })
    emptyTailMon.evaluate(emptyTailSnap, 1_000)
    emptyTailMon.evaluate({ ...emptyTailSnap, revision: 61 }, 3_000)
    emptyTailMon.evaluate({ ...emptyTailSnap, revision: 62 }, 5_000)
    assert.equal(emptyTailReclaimed, 0, 'empty/unparseable tail with incomplete evidence must block onStallExhausted')

    // Steward Blocker #3: findTurnStartIndex MUST scale linearly O(N) on consecutive non-turn-ending SYSTEM_MESSAGE steps
    const { findTurnStartIndex } = await import('../engine/antigravitySwarmFormat.js')
    const measureTypeReads = (nSys: number): number => {
      let reads = 0
      const wrap = (obj: Record<string, unknown>) =>
        new Proxy(obj, {
          get(target, prop, receiver) {
            if (prop === 'type') reads += 1
            return Reflect.get(target, prop, receiver)
          },
        })
      const seq: Record<string, unknown>[] = [
        wrap({ step_index: 0, type: 'USER_INPUT', status: 'DONE' }),
        wrap({ step_index: 1, type: 'TOOL_CALL', tool_call_id: 'long-a', tool_name: 'run_command', status: 'ACTIVE' }),
        ...Array.from({ length: nSys }, (_, k) =>
          wrap({ step_index: 2 + k, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `reminder ${k}` }),
        ),
      ]
      assert.equal(findTurnStartIndex(seq), 0)
      return reads
    }
    const r32 = measureTypeReads(32)
    const r64 = measureTypeReads(64)
    const r128 = measureTypeReads(128)
    assert.ok(r128 <= 200, `findTurnStartIndex must be O(N), got ${r128} type reads for N=128`)
    assert.ok(r128 - r64 <= (r64 - r32) * 2.5 + 4, `type reads must grow linearly (r32=${r32}, r64=${r64}, r128=${r128})`)

    // Steward R2 Blocker #1: ERROR_MESSAGE while background task is still active MUST keep failed/lastError
    // AND block onStallExhausted (0 before task finishes, 1 after task finishes)
    const errBgTaskId = `${WORKER_CONV}/task-err-bg-1`
    const errWithLiveBg = [
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'RUNNING', content: `Tool is running as a background task with task id: ${errBgTaskId}` }),
      JSON.stringify({ step_index: 2, type: 'ERROR_MESSAGE', status: 'ERROR', content: 'quota exceeded' }),
    ]
    await writeFile(workerTranscript, `${errWithLiveBg.join('\n')}\n`)
    const errLiveSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 70,
    })!
    const errLiveWorker = errLiveSnap.members.find((m) => m.name === 'parser')!
    assert.equal(errLiveWorker.failed, true, 'ERROR_MESSAGE must still surface failed=true')
    assert.ok(errLiveWorker.lastError?.includes('quota exceeded'))
    assert.equal(errLiveWorker.livenessEvidencePartial, true, 'active bg task on ERROR_MESSAGE must set livenessEvidencePartial=true')
    let errLiveReclaimed = 0
    const errLiveMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { errLiveReclaimed += 1 },
    })
    errLiveMon.evaluate(errLiveSnap, 1_000)
    errLiveMon.evaluate({ ...errLiveSnap, revision: 71 }, 3_000)
    errLiveMon.evaluate({ ...errLiveSnap, revision: 72 }, 5_000)
    assert.equal(errLiveReclaimed, 0, 'ERROR_MESSAGE with active bg task must NOT trigger onStallExhausted')

    // Positive control: once errBgTaskId terminates, onStallExhausted fires normally (1)
    const errAfterBgDone = [
      ...errWithLiveBg,
      JSON.stringify({ step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `[Message] sender=${errBgTaskId} content=Task id "${errBgTaskId}" finished with result: ok` }),
      JSON.stringify({ step_index: 4, type: 'ERROR_MESSAGE', status: 'ERROR', content: 'quota exceeded' }),
    ]
    await writeFile(workerTranscript, `${errAfterBgDone.join('\n')}\n`)
    const errDoneSnap = readAntigravitySwarmSnapshot({
      brainDir, conversationId: COORD_CONV, phase: 'running', revision: 73,
    })!
    const errDoneWorker = errDoneSnap.members.find((m) => m.name === 'parser')!
    assert.equal(errDoneWorker.failed, true)
    assert.notEqual(errDoneWorker.livenessEvidencePartial, true)
    let errDoneReclaimed = 0
    const errDoneMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { errDoneReclaimed += 1 },
    })
    errDoneMon.evaluate(errDoneSnap, 1_000)
    errDoneMon.evaluate({ ...errDoneSnap, revision: 74 }, 3_000)
    errDoneMon.evaluate({ ...errDoneSnap, revision: 75 }, 5_000)
    assert.equal(errDoneReclaimed, 1, 'after bg task finishes, errored stalled swarm must reclaim normally')

    // Steward R2 Blocker #2: O(N) indexed ID lookup in findTurnStartIndex for distinct-ID tool pairs
    // (both standalone and interleaved with SYSTEM_MESSAGEs)
    const measureToolPairOps = (nPairs: number, interleaveSys: boolean): number => {
      let propReads = 0
      const wrap = (obj: Record<string, unknown>) =>
        new Proxy(obj, {
          get(target, prop, receiver) {
            if (prop === 'type' || prop === 'tool_call_id' || prop === 'call_id' || prop === 'id') propReads += 1
            return Reflect.get(target, prop, receiver)
          },
        })
      const seq: Record<string, unknown>[] = [wrap({ step_index: 0, type: 'USER_INPUT', status: 'DONE' })]
      let idx = 1
      for (let k = 0; k < nPairs; k += 1) {
        seq.push(wrap({ step_index: idx++, type: 'TOOL_CALL', tool_call_id: `cid-${k}`, tool_name: 'run_command', status: 'ACTIVE' }))
        if (interleaveSys) seq.push(wrap({ step_index: idx++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `tick ${k}` }))
        seq.push(wrap({ step_index: idx++, type: 'TOOL_RESULT', tool_call_id: `cid-${k}`, tool_name: 'run_command', status: 'DONE', content: 'ok' }))
      }
      assert.equal(findTurnStartIndex(seq), 0)
      return propReads
    }
    const p32 = measureToolPairOps(32, false)
    const p64 = measureToolPairOps(64, false)
    const p128 = measureToolPairOps(128, false)
    assert.ok(p128 - p64 <= (p64 - p32) * 2.5 + 16, `tool-pair ops must scale linearly (p32=${p32}, p64=${p64}, p128=${p128})`)
    const i32 = measureToolPairOps(32, true)
    const i64 = measureToolPairOps(64, true)
    const i128 = measureToolPairOps(128, true)
    assert.ok(i128 - i64 <= (i64 - i32) * 2.5 + 16, `interleaved tool+sys ops must scale linearly (i32=${i32}, i64=${i64}, i128=${i128})`)

    // Steward R3 Blocker: internal candidate visit counts across ALL 3 paths
    // (direct ID, planner-no-ID -> direct-ID bind, and anonymous GENERIC DONE + final swarm_wait)
    const {
      resetTurnReductionCandidateVisitsForTests,
      getTurnReductionCandidateVisitsForTests,
    } = await import('../engine/antigravitySwarmFormat.js')
    const measurePlannerBindVisits = (nEpochs: number): number => {
      const seq: Record<string, unknown>[] = [{ step_index: 0, type: 'USER_INPUT', status: 'DONE' }]
      let si = 1
      for (let e = 0; e < nEpochs; e += 1) {
        seq.push({ step_index: si++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', arguments: { CommandLine: `cmd-${e}` } }] })
        seq.push({ step_index: si++, type: 'TOOL_CALL', tool_call_id: `late-id-${e}`, tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: `cmd-${e}` } })
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_call_id: `late-id-${e}`, tool_name: 'run_command', status: 'DONE', content: 'ok' })
      }
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 0)
      return getTurnReductionCandidateVisitsForTests()
    }
    assert.equal(measurePlannerBindVisits(32), 32, 'planner-no-ID -> direct-ID bind must visit 1 candidate per epoch (N=32)')
    assert.equal(measurePlannerBindVisits(64), 64, 'planner-no-ID -> direct-ID bind must visit 1 candidate per epoch (N=64)')
    assert.equal(measurePlannerBindVisits(128), 128, 'planner-no-ID -> direct-ID bind must visit 1 candidate per epoch (N=128)')

    const measureAnonGenericVisits = (nEpochs: number): number => {
      const seq: Record<string, unknown>[] = [{ step_index: 0, type: 'USER_INPUT', status: 'DONE' }]
      let si = 1
      for (let e = 0; e < nEpochs; e += 1) {
        seq.push({ step_index: si++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', arguments: { CommandLine: `anon-${e}` } }] })
        seq.push({ step_index: si++, type: 'GENERIC', status: 'DONE', content: `out-${e}` })
      }
      const waitSysIdx = si + 2
      seq.push({ step_index: si++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] })
      seq.push({ step_index: si++, type: 'GENERIC', status: 'DONE', content: 'parked' })
      seq.push({ step_index: si++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' })
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), waitSysIdx)
      return getTurnReductionCandidateVisitsForTests()
    }
    assert.ok(measureAnonGenericVisits(32) <= 40, 'anonymous GENERIC DONE epochs must settle in O(N) (N=32)')
    assert.ok(measureAnonGenericVisits(64) <= 72, 'anonymous GENERIC DONE epochs must settle in O(N) (N=64)')
    assert.ok(measureAnonGenericVisits(128) <= 140, 'anonymous GENERIC DONE epochs must settle in O(N) (N=128)')

    // Steward R4/R5 Blocker (1): unfinished parallel tool across 32/64/128 epochs of named-without-ID swarm_wait + SYSTEM_MESSAGE
    // must keep unfinished tool active with O(N) candidate visits AND zero historical set copies
    const {
      findActiveNonBoardToolInTurn,
      getTurnReductionMetricsForTests,
    } = await import('../engine/antigravitySwarmFormat.js')
    const measureUnfinishedWithNamedWaits = (nEpochs: number) => {
      const seq: Record<string, unknown>[] = [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
        { step_index: 1, type: 'TOOL_CALL', tool_call_id: 'long-sibling', tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: 'sleep 999' } },
      ]
      let si = 2
      for (let e = 0; e < nEpochs; e += 1) {
        seq.push({ step_index: si++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: e + 1 } }] })
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_name: 'swarm_wait', status: 'DONE', content: 'parked' })
        seq.push({ step_index: si++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `reminder ${e}` })
      }
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 0, 'unfinished parallel tool must remain active across named swarm_wait + SYSTEM_MESSAGE epochs')
      return getTurnReductionMetricsForTests()
    }
    for (const [n, maxVisits] of [[32, 40], [64, 72], [128, 140]] as const) {
      const m = measureUnfinishedWithNamedWaits(n)
      assert.ok(m.candidateVisits <= maxVisits, `named fallback wait visits must be O(N) (N=${n}, got=${m.candidateVisits})`)
      assert.equal(m.setCopies, 0, `boundary snapshot must NEVER clone historical accounted set (N=${n})`)
      assert.equal(m.bucketWrites, n, `wait-only epochs must have at most 1 bucket write/epoch (N=${n})`)
    }
    // Also verify non-board pending fallback during SYSTEM_MESSAGE uses delta overlay with 0 historical set copies
    const measureNonBoardOverlaySnapshot = (nEpochs: number) => {
      const seq: Record<string, unknown>[] = [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
        { step_index: 1, type: 'TOOL_CALL', tool_call_id: 'long-sibling', tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: 'sleep 999' } },
      ]
      let si = 2
      for (let e = 0; e < nEpochs; e += 1) {
        seq.push({ step_index: si++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: `f${e}.ts` } }, { name: 'swarm_wait', arguments: { since: e + 1 } }] })
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'ok' })
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_name: 'swarm_wait', status: 'DONE', content: 'parked' })
        seq.push({ step_index: si++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `tick ${e}` })
      }
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 0)
      return getTurnReductionMetricsForTests()
    }
    for (const n of [32, 64, 128] as const) {
      const m = measureNonBoardOverlaySnapshot(n)
      assert.ok(m.candidateVisits <= 3 * n + 8, `non-board overlay visits must scale linearly (N=${n}, got=${m.candidateVisits})`)
      assert.equal(m.setCopies, 0, `non-board overlay snapshot must do 0 historical set copies (N=${n})`)
    }

    // Steward R4/R5 Blocker (2): single planner batch with 32/64/128 same-name distinct-args OR ambiguous identical-args calls
    // must keep BOTH candidate visits and bucket writes strictly O(N) (zero tail shifting on ambiguity)
    const measureSameNameBatchLateIds = (nCalls: number, identicalArgs: boolean) => {
      const seq: Record<string, unknown>[] = [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: Array.from({ length: nCalls }, (_, k) => ({
            name: 'run_command',
            arguments: { CommandLine: identicalArgs ? 'echo same' : `echo ${k}` },
          })),
        },
      ]
      let si = 2
      for (let k = 0; k < nCalls; k += 1) {
        const cmd = identicalArgs ? 'echo same' : `echo ${k}`
        seq.push({ step_index: si++, type: 'TOOL_CALL', tool_call_id: `batch-id-${k}`, tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: cmd } })
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_call_id: `batch-id-${k}`, tool_name: 'run_command', status: 'DONE', content: 'ok' })
      }
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 0)
      return getTurnReductionMetricsForTests()
    }
    for (const n of [32, 64, 128] as const) {
      const distinct = measureSameNameBatchLateIds(n, false)
      assert.equal(distinct.candidateVisits, n, `distinct-args batch visits must be 1*N (N=${n})`)
      assert.equal(distinct.bucketWrites, n, `distinct-args batch bucket writes must be 1*N (N=${n})`)
      const ambiguous = measureSameNameBatchLateIds(n, true)
      assert.equal(ambiguous.candidateVisits, 2 * n, `ambiguous identical-args batch visits must be 2*N (N=${n})`)
      assert.equal(ambiguous.bucketWrites, n, `ambiguous identical-args batch must NOT rewrite bucket tail (writes must be 1*N, N=${n})`)
    }

    // Steward R5 Blocker (boundaryIntegrity): ONE DONE credential with ID must NEVER settle two different calls across epochs.
    // Five-step out-of-order record: Epoch 1 call A (no ID) + DONE(cid-B, run_command) -> Epoch 2 call B (no ID) + TOOL_CALL ACTIVE(cid-B, args B)
    // must reassign cid-B to call B, keep call A active (working), and trigger 0 SwarmStallMonitor reclaims!
    const crossEpochOutOfOrderSteps: Record<string, unknown>[] = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'cmd-A' } }] },
      { step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'cid-B', tool_name: 'run_command', status: 'DONE', content: 'b done early' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'cmd-B' } }] },
      { step_index: 4, type: 'TOOL_CALL', tool_call_id: 'cid-B', tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: 'cmd-B' } },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    const activeA = findActiveNonBoardToolInTurn(crossEpochOutOfOrderSteps, 4, [{ name: 'swarm_wait', arguments: { since: 1 } }])
    assert.deepEqual(activeA, { name: 'run_command', args: { CommandLine: 'cmd-A' } }, 'R5: single DONE(cid-B) must NOT settle both call A and call B')
    await writeFile(workerTranscript, `${crossEpochOutOfOrderSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r5Snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 80 })!
    const r5Worker = r5Snap.members.find((m) => m.name === 'parser')!
    assert.equal(r5Worker.status, 'working', 'R5: watcher must classify worker as working while call A remains active')
    let r5Reclaimed = 0
    const r5Mon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r5Reclaimed += 1 },
    })
    r5Mon.evaluate(r5Snap, 1_000)
    r5Mon.evaluate({ ...r5Snap, revision: 81 }, 3_000)
    r5Mon.evaluate({ ...r5Snap, revision: 82 }, 5_000)
    assert.equal(r5Reclaimed, 0, 'R5: single DONE(cid-B) must NOT trigger SwarmStallMonitor reclaim while call A is active')
    // Also verify direct-start variant (no planner call B in epoch 2, direct TOOL_CALL ACTIVE with cid-B)
    const crossEpochDirectSteps: Record<string, unknown>[] = [
      crossEpochOutOfOrderSteps[0]!,
      crossEpochOutOfOrderSteps[1]!,
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
      { step_index: 4, type: 'TOOL_CALL', tool_call_id: 'cid-B', tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: 'cmd-B' } },
    ]
    const activeADirect = findActiveNonBoardToolInTurn(crossEpochDirectSteps, 2, [{ name: 'swarm_wait', arguments: { since: 1 } }])
    assert.deepEqual(activeADirect, { name: 'run_command', args: { CommandLine: 'cmd-A' } }, 'R5 direct variant: call A must stay active when direct call B claims cid-B')
    // Positive control: once call A also receives its own DONE (in epoch 1), worker returns to waiting and reclaimable (1)
    const crossEpochBothDone = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-A', name: 'run_command', arguments: { CommandLine: 'cmd-A' } }] },
      { step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'cid-B', tool_name: 'run_command', status: 'DONE', content: 'b done early' },
      { step_index: 3, type: 'TOOL_RESULT', tool_call_id: 'cid-A', tool_name: 'run_command', status: 'DONE', content: 'a done' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', arguments: { CommandLine: 'cmd-B' } }] },
      { step_index: 5, type: 'TOOL_CALL', tool_call_id: 'cid-B', tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: 'cmd-B' } },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${crossEpochBothDone.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r5DoneSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 83 })!
    assert.equal(r5DoneSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R5 positive control: settling both calls restores waiting')
    let r5DoneReclaimed = 0
    const r5DoneMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r5DoneReclaimed += 1 },
    })
    r5DoneMon.evaluate(r5DoneSnap, 1_000)
    r5DoneMon.evaluate({ ...r5DoneSnap, revision: 84 }, 3_000)
    r5DoneMon.evaluate({ ...r5DoneSnap, revision: 85 }, 5_000)
    assert.equal(r5DoneReclaimed, 1, 'R5 positive control: genuine deadlock reclaims once both calls settle')

    // Steward R6 Blocker (1) boundaryIntegrity: order-independent credential ownership when BOTH call A and call B
    // have independent DONEs in epoch 1 (both B->A and A->B permutations for unidentified AND identified A DONEs)
    const runOrderPermutation = async (
      firstDone: Record<string, unknown>, secondDone: Record<string, unknown>, revBase: number, label: string,
    ): Promise<void> => {
      const seq: Record<string, unknown>[] = [
        { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/a.ts' } }] },
        { ...firstDone, step_index: 2 },
        { ...secondDone, step_index: 3 },
        { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/b.ts' } }] },
        { step_index: 5, type: 'TOOL_CALL', tool_call_id: 'cid-B', tool_name: 'read_file', status: 'ACTIVE', arguments: { Path: '/repo/b.ts' } },
        { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
      ]
      assert.equal(findActiveNonBoardToolInTurn(seq, 5, [{ name: 'swarm_wait', arguments: { since: 1 } }]), null, `${label}: both calls must settle`)
      await writeFile(workerTranscript, `${seq.map((s) => JSON.stringify(s)).join('\n')}\n`)
      const snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: revBase })!
      assert.equal(snap.members.find((m) => m.name === 'parser')!.status, 'waiting', `${label}: status must be waiting`)
      let reclaims = 0
      const mon = new SwarmStallMonitor({
        stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
        onStallExhausted: () => { reclaims += 1 },
      })
      mon.evaluate(snap, 1_000)
      mon.evaluate({ ...snap, revision: revBase + 1 }, 3_000)
      mon.evaluate({ ...snap, revision: revBase + 2 }, 5_000)
      assert.equal(reclaims, 1, `${label}: genuine deadlock must reclaim (1) regardless of DONE order`)
    }
    const doneB = { type: 'TOOL_RESULT', tool_call_id: 'cid-B', tool_name: 'read_file', status: 'DONE', content: 'b done' }
    const doneAUnid = { type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'a done' }
    const doneAId = { type: 'TOOL_RESULT', tool_call_id: 'cid-A', tool_name: 'read_file', status: 'DONE', content: 'a done' }
    await runOrderPermutation(doneB, doneAUnid, 90, 'R6 B->A(unid)')
    await runOrderPermutation(doneAUnid, doneB, 93, 'R6 A(unid)->B')
    await runOrderPermutation(doneB, doneAId, 96, 'R6 B->A(id)')
    await runOrderPermutation(doneAId, doneB, 99, 'R6 A(id)->B')

    // Steward R6 Blocker (2) complexityDrift: ID-only DONEs (no tool_name) across 32/64/128 swarm_wait + SYSTEM_MESSAGE epochs
    // must keep parallel tool active, STILL allow late exact-ID claim, and scale ID lookups strictly linearly O(N)
    const measureIdOnlyPendingLookups = (nEpochs: number) => {
      const seq: Record<string, unknown>[] = [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
        { step_index: 1, type: 'TOOL_CALL', tool_call_id: 'long-sibling', tool_name: 'run_command', status: 'ACTIVE', arguments: { CommandLine: 'sleep 999' } },
      ]
      let si = 2
      for (let e = 0; e < nEpochs; e += 1) {
        seq.push({ step_index: si++, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: e + 1 } }] })
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_call_id: `id-only-${e}`, status: 'DONE', content: 'done' })
        seq.push({ step_index: si++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `tick ${e}` })
      }
      // Late exact-ID claim for id-only-0 must still succeed and leave only long-sibling active
      seq.push({ step_index: si++, type: 'TOOL_CALL', tool_call_id: 'id-only-0', tool_name: 'read_file', status: 'ACTIVE', arguments: { Path: '/repo/late.ts' } })
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 0, `R6 id-only pending: parallel tool must remain active (N=${nEpochs})`)
      const active = findActiveNonBoardToolInTurn(seq, -1, [])
      assert.deepEqual(active, { name: 'run_command', args: { CommandLine: 'sleep 999' } }, `R6 id-only pending: late id-only-0 must claim and leave only long-sibling active (N=${nEpochs})`)
      return getTurnReductionMetricsForTests()
    }
    const idm32 = measureIdOnlyPendingLookups(32)
    const idm64 = measureIdOnlyPendingLookups(64)
    const idm128 = measureIdOnlyPendingLookups(128)
    assert.ok(idm128.idLookups <= 300, `R6 idLookups across findTurnStartIndex+findActive must be O(N), got ${idm128.idLookups}`)
    assert.ok(
      idm128.idLookups - idm64.idLookups <= (idm64.idLookups - idm32.idLookups) * 2.2 + 8,
      `R6 idLookups must scale linearly (32=${idm32.idLookups}, 64=${idm64.idLookups}, 128=${idm128.idLookups})`,
    )
    assert.equal(idm128.setCopies, 0)

    // Steward R7 Blocker (boundaryIntegrity): speculative ID-bearing DONE(B, read_file) + swarm_wait DONE + SYSTEM_MESSAGE
    // MUST NOT irreversibly cut turnStart when a later step registers read_file(B) & replays DONE(B), leaving A unfinished!
    // Test BOTH the planner-next-epoch variant AND the direct-TOOL_CALL-same-epoch variant, plus positive control with A's own DONE.
    for (const [variant, postSysSteps, revBase] of [
      [
        'direct-TOOL_CALL',
        [
          { step_index: 5, type: 'TOOL_CALL', tool_call_id: 'cid-B', tool_name: 'read_file', status: 'ACTIVE', arguments: { Path: '/repo/b.ts' } },
          { step_index: 6, type: 'TOOL_RESULT', tool_call_id: 'cid-B', tool_name: 'read_file', status: 'DONE', content: 'b done replay' },
          { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] },
        ],
        105,
      ],
      [
        'planner-next-epoch',
        [
          { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/b.ts' } }] },
          { step_index: 6, type: 'TOOL_CALL', tool_call_id: 'cid-B', tool_name: 'read_file', status: 'ACTIVE', arguments: { Path: '/repo/b.ts' } },
          { step_index: 7, type: 'TOOL_RESULT', tool_call_id: 'cid-B', tool_name: 'read_file', status: 'DONE', content: 'b done replay' },
          { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] },
        ],
        110,
      ],
    ] as const) {
      const r7Steps: Record<string, unknown>[] = [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'read_file', arguments: { Path: '/repo/a.ts' } },
            { name: 'swarm_wait', arguments: { since: 1 } },
          ],
        },
        { step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'cid-B', tool_name: 'read_file', status: 'DONE', content: 'b done early' },
        { step_index: 3, type: 'TOOL_RESULT', tool_name: 'swarm_wait', status: 'DONE', content: 'parked' },
        { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>' },
        ...postSysSteps,
      ]
      assert.equal(findTurnStartIndex(r7Steps), 0, `R7 ${variant}: speculative cut MUST be revoked when B reclaims cid-B`)
      await writeFile(workerTranscript, `${r7Steps.map((s) => JSON.stringify(s)).join('\n')}\n`)
      const snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: revBase })!
      assert.equal(snap.members.find((m) => m.name === 'parser')!.status, 'working', `R7 ${variant}: A is unfinished -> working`)
      let reclaims = 0
      const mon = new SwarmStallMonitor({
        stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
        onStallExhausted: () => { reclaims += 1 },
      })
      mon.evaluate(snap, 1_000)
      mon.evaluate({ ...snap, revision: revBase + 1 }, 3_000)
      mon.evaluate({ ...snap, revision: revBase + 2 }, 5_000)
      assert.equal(reclaims, 0, `R7 ${variant}: unfinished A across speculative SYSTEM_MESSAGE cut must trigger 0 reclaims`)

      // Positive control: adding A's own independent DONE allows reclaim (1)
      const r7WithADone = [
        r7Steps[0]!,
        r7Steps[1]!,
        { step_index: 25, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'a done' },
        ...r7Steps.slice(2),
      ]
      await writeFile(workerTranscript, `${r7WithADone.map((s) => JSON.stringify(s)).join('\n')}\n`)
      const doneSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: revBase + 3 })!
      assert.equal(doneSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', `R7 ${variant} positive: with A DONE -> waiting`)
      let doneReclaims = 0
      const doneMon = new SwarmStallMonitor({
        stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
        onStallExhausted: () => { doneReclaims += 1 },
      })
      doneMon.evaluate(doneSnap, 1_000)
      doneMon.evaluate({ ...doneSnap, revision: revBase + 4 }, 3_000)
      doneMon.evaluate({ ...doneSnap, revision: revBase + 5 }, 5_000)
      assert.equal(doneReclaims, 1, `R7 ${variant} positive: once A has its own DONE, deadlock reclaims (1)`)
    }

    // Steward R7 complexityDrift concern: same-epoch alternating GENERIC DONE + SYSTEM_MESSAGE across 32/64/128 calls
    // must keep candidate visits strictly O(N) (not N*(N+1))
    const measureSameEpochGenericAlternating = (nCalls: number) => {
      const seq: Record<string, unknown>[] = [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            ...Array.from({ length: nCalls }, (_, k) => ({ name: 'read_file', arguments: { Path: `/repo/g-${k}.ts` } })),
            { name: 'swarm_wait', arguments: { since: 1 } },
          ],
        },
        { step_index: 2, type: 'TOOL_RESULT', tool_name: 'swarm_wait', status: 'DONE', content: 'parked' },
      ]
      let si = 3
      for (let k = 0; k < nCalls; k += 1) {
        seq.push({ step_index: si++, type: 'GENERIC', status: 'DONE', content: `done-${k}` })
        seq.push({ step_index: si++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `tick-${k}` })
      }
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 0)
      return getTurnReductionMetricsForTests()
    }
    for (const n of [32, 64, 128] as const) {
      const m = measureSameEpochGenericAlternating(n)
      assert.ok(m.candidateVisits <= n + 8, `R7 same-epoch alternating GENERIC+SYSTEM_MESSAGE must be O(N) (N=${n}, got=${m.candidateVisits})`)
    }

    // Steward R8 Blocker (1) boundaryIntegrity: replaying a pre-cut consumed DONE (same ID & step_index) after SYSTEM_MESSAGE
    // MUST NOT settle a newly started post-cut call C (both with and without replay -> C stays working & 0 reclaims, until C's own DONE)
    for (const [withReplay, revBase] of [[true, 120], [false, 126]] as const) {
      const replaySteps: Record<string, unknown>[] = [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'read_file', arguments: { Path: '/repo/a.ts' } },
            { name: 'swarm_wait', arguments: { since: 1 } },
          ],
        },
        { step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'cid-A', tool_name: 'read_file', status: 'DONE', content: 'a done' },
        { step_index: 3, type: 'TOOL_RESULT', tool_name: 'swarm_wait', status: 'DONE', content: 'parked' },
        { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
        { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/c.ts' } }] },
        ...(withReplay ? [{ step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'cid-A', tool_name: 'read_file', status: 'DONE', content: 'a done' }] : []),
        { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] },
      ]
      await writeFile(workerTranscript, `${replaySteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
      const snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: revBase })!
      assert.equal(snap.members.find((m) => m.name === 'parser')!.status, 'working', `R8 replay=${withReplay}: C must remain working`)
      let reclaims = 0
      const mon = new SwarmStallMonitor({
        stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
        onStallExhausted: () => { reclaims += 1 },
      })
      mon.evaluate(snap, 1_000)
      mon.evaluate({ ...snap, revision: revBase + 1 }, 3_000)
      mon.evaluate({ ...snap, revision: revBase + 2 }, 5_000)
      assert.equal(reclaims, 0, `R8 replay=${withReplay}: C must block stall reclaim`)

      // Positive control: once C receives its own DONE, worker becomes waiting and reclaims (1)
      const cDoneSteps = [
        ...replaySteps.slice(0, -1),
        { step_index: 7, type: 'TOOL_RESULT', tool_call_id: 'cid-C', tool_name: 'read_file', status: 'DONE', content: 'c done' },
        replaySteps[replaySteps.length - 1]!,
      ]
      await writeFile(workerTranscript, `${cDoneSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
      const doneSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: revBase + 3 })!
      assert.equal(doneSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', `R8 replay=${withReplay} positive: C done -> waiting`)
      let doneReclaims = 0
      const doneMon = new SwarmStallMonitor({
        stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
        onStallExhausted: () => { doneReclaims += 1 },
      })
      doneMon.evaluate(doneSnap, 1_000)
      doneMon.evaluate({ ...doneSnap, revision: revBase + 4 }, 3_000)
      doneMon.evaluate({ ...doneSnap, revision: revBase + 5 }, 5_000)
      assert.equal(doneReclaims, 1, `R8 replay=${withReplay} positive: once C finishes, reclaim fires (1)`)
    }

    // Steward R8 Blocker (2) boundaryIntegrity: canonical JSON args matching ignores object key order
    // (swapped {Path, StartLine} vs {StartLine, Path} binds & settles cleanly -> waiting/reclaim=1; distinct Path stays separate -> working/reclaim=0)
    const swappedKeyOrderSteps = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/a.ts', StartLine: 10 } }] },
      { step_index: 2, type: 'TOOL_CALL', tool_call_id: 'cid-swap', tool_name: 'read_file', status: 'ACTIVE', arguments: { StartLine: 10, Path: '/repo/a.ts' } },
      { step_index: 3, type: 'TOOL_RESULT', tool_call_id: 'cid-swap', tool_name: 'read_file', status: 'DONE', content: 'ok' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${swappedKeyOrderSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const swapSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 132 })!
    assert.equal(swapSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R8 swapped JSON key order must bind same planner call -> waiting')
    let swapReclaims = 0
    const swapMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { swapReclaims += 1 },
    })
    swapMon.evaluate(swapSnap, 1_000)
    swapMon.evaluate({ ...swapSnap, revision: 133 }, 3_000)
    swapMon.evaluate({ ...swapSnap, revision: 134 }, 5_000)
    assert.equal(swapReclaims, 1, 'R8 swapped JSON key order must allow genuine deadlock reclaim (1)')
    // Also verify multi-call ArgsBucket matches swapped key order in same batch
    const batchSwapSteps = [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'read_file', arguments: { Path: '/repo/a.ts', StartLine: 1 } },
          { name: 'read_file', arguments: { Path: '/repo/b.ts', StartLine: 2 } },
        ],
      },
      { step_index: 2, type: 'TOOL_CALL', tool_call_id: 'bs-1', tool_name: 'read_file', status: 'ACTIVE', arguments: { StartLine: 1, Path: '/repo/a.ts' } },
      { step_index: 3, type: 'TOOL_RESULT', tool_call_id: 'bs-1', tool_name: 'read_file', status: 'DONE', content: 'a ok' },
      { step_index: 4, type: 'TOOL_CALL', tool_call_id: 'bs-2', tool_name: 'read_file', status: 'ACTIVE', arguments: { StartLine: 2, Path: '/repo/b.ts' } },
      { step_index: 5, type: 'TOOL_RESULT', tool_call_id: 'bs-2', tool_name: 'read_file', status: 'DONE', content: 'b ok' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    assert.equal(findActiveNonBoardToolInTurn(batchSwapSteps, 5, [{ name: 'swarm_wait', arguments: { since: 1 } }]), null, 'R8 multi-call ArgsBucket must match swapped key order')

    // Steward R8 complexityDrift concern: same-epoch N distinct-tool named DONEs + 1 unfinished call + N alternating SYSTEM_MESSAGE
    // must keep boundary queries strictly O(1) (0 named rescan visits per SYSTEM_MESSAGE, total O(N) not O(N^2))
    const measureSameEpochNamedAlternating = (nTools: number) => {
      const seq: Record<string, unknown>[] = [
        { step_index: 0, type: 'USER_INPUT', status: 'DONE' },
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            ...Array.from({ length: nTools }, (_, k) => ({ name: `custom_tool_${k}`, arguments: { idx: k } })),
            { name: 'still_running_tool', arguments: { keep: true } },
            { name: 'swarm_wait', arguments: { since: 1 } },
          ],
        },
      ]
      let si = 2
      for (let k = 0; k < nTools; k += 1) {
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_name: `custom_tool_${k}`, status: 'DONE', content: 'ok' })
      }
      for (let k = 0; k < nTools; k += 1) {
        seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_name: 'swarm_wait', status: 'DONE', content: 'parked' })
        seq.push({ step_index: si++, type: 'SYSTEM_MESSAGE', status: 'DONE', content: `tick-${k}` })
      }
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 0)
      return getTurnReductionMetricsForTests()
    }
    for (const n of [32, 64, 128] as const) {
      const m = measureSameEpochNamedAlternating(n)
      assert.ok(m.candidateVisits <= n + 8, `R8 same-epoch N distinct named DONEs + N SYSTEM_MESSAGE must be O(N) (N=${n}, got=${m.candidateVisits})`)
    }

    // Steward R9 Blocker (boundaryIntegrity): after a certain cut (empty PLANNER DONE + SYSTEM_MESSAGE),
    // an explicit ACTIVE report for a previously declared call ID that NEVER received a tool DONE
    // MUST restore active liveness (working, 0 reclaims), while receiving A's own DONE restores waiting/reclaim=1.
    const postCutActiveSteps: Record<string, unknown>[] = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r9-a', name: 'read_file', arguments: { Path: '/repo/r9.ts' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 4, type: 'TOOL_CALL', tool_call_id: 'cid-r9-a', tool_name: 'read_file', status: 'ACTIVE', arguments: { Path: '/repo/r9.ts' } },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${postCutActiveSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r9ActiveSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 140 })!
    assert.equal(r9ActiveSnap.members.find((m) => m.name === 'parser')!.status, 'working', 'R9: post-certain-cut explicit ACTIVE for unsettled ID must restore working')
    let r9ActiveReclaims = 0
    const r9ActiveMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r9ActiveReclaims += 1 },
    })
    r9ActiveMon.evaluate(r9ActiveSnap, 1_000)
    r9ActiveMon.evaluate({ ...r9ActiveSnap, revision: 141 }, 3_000)
    r9ActiveMon.evaluate({ ...r9ActiveSnap, revision: 142 }, 5_000)
    assert.equal(r9ActiveReclaims, 0, 'R9: post-certain-cut ACTIVE call without tool DONE must trigger 0 reclaims')

    // Positive control: once cid-r9-a receives its own DONE, worker returns to waiting and reclaims (1)
    const postCutActiveDoneSteps: Record<string, unknown>[] = [
      ...postCutActiveSteps.slice(0, 4),
      { step_index: 5, type: 'TOOL_RESULT', tool_call_id: 'cid-r9-a', tool_name: 'read_file', status: 'DONE', content: 'ok' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${postCutActiveDoneSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r9DoneSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 143 })!
    assert.equal(r9DoneSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R9 positive: once A receives its own DONE -> waiting')
    let r9DoneReclaims = 0
    const r9DoneMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r9DoneReclaims += 1 },
    })
    r9DoneMon.evaluate(r9DoneSnap, 1_000)
    r9DoneMon.evaluate({ ...r9DoneSnap, revision: 144 }, 3_000)
    r9DoneMon.evaluate({ ...r9DoneSnap, revision: 145 }, 5_000)
    assert.equal(r9DoneReclaims, 1, 'R9 positive: settled A restores deadlock reclaim (1)')

    // Guard control: if cid-r9-a ALREADY received DONE before the certain cut, a stale post-cut ACTIVE must NOT resurrect it
    const postCutStaleActiveAfterDone: Record<string, unknown>[] = [
      postCutActiveSteps[0]!,
      { step_index: 2, type: 'TOOL_RESULT', tool_call_id: 'cid-r9-a', tool_name: 'read_file', status: 'DONE', content: 'already done' },
      { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 4, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 5, type: 'TOOL_CALL', tool_call_id: 'cid-r9-a', tool_name: 'read_file', status: 'ACTIVE', arguments: { Path: '/repo/r9.ts' } },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${postCutStaleActiveAfterDone.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r9StaleSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 146 })!
    assert.equal(r9StaleSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R9 guard: already-DONE ID must NOT be resurrected by stale ACTIVE')

    // Steward R10 Blocker (1): restoring known pre-cut ID A whose post-cut ACTIVE omits args MUST preserve A's identity
    // and NEVER bind A onto a newly declared post-cut unnamed call C (c.ts)! After DONE(A), C stays working/reclaim=0 until C finishes.
    const r10OmitArgsSteps: Record<string, unknown>[] = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r10-a', name: 'read_file', arguments: { Path: '/repo/a.ts' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/c.ts' } }] },
      { step_index: 5, type: 'TOOL_CALL', tool_call_id: 'cid-r10-a', tool_name: 'read_file', status: 'ACTIVE' },
      { step_index: 6, type: 'TOOL_RESULT', tool_call_id: 'cid-r10-a', tool_name: 'read_file', status: 'DONE', content: 'a done' },
      { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${r10OmitArgsSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r10CSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 150 })!
    const r10CWorker = r10CSnap.members.find((m) => m.name === 'parser')!
    assert.equal(r10CWorker.status, 'working', 'R10 #1: ACTIVE(A) without args + DONE(A) must NOT steal unnamed call C')
    assert.equal(r10CWorker.activity, '阅读 c.ts', 'R10 #1: active call must remain c.ts')
    let r10CReclaims = 0
    const r10CMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r10CReclaims += 1 },
    })
    r10CMon.evaluate(r10CSnap, 1_000)
    r10CMon.evaluate({ ...r10CSnap, revision: 151 }, 3_000)
    r10CMon.evaluate({ ...r10CSnap, revision: 152 }, 5_000)
    assert.equal(r10CReclaims, 0, 'R10 #1: unfinished C must block stall reclaim')
    const r10CDoneSteps: Record<string, unknown>[] = [
      ...r10OmitArgsSteps.slice(0, -1),
      { step_index: 8, type: 'TOOL_RESULT', tool_call_id: 'cid-r10-c', tool_name: 'read_file', status: 'DONE', content: 'c done' },
      r10OmitArgsSteps[r10OmitArgsSteps.length - 1]!,
    ]
    await writeFile(workerTranscript, `${r10CDoneSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r10CDoneSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 153 })!
    assert.equal(r10CDoneSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R10 #1 positive: C done -> waiting')
    let r10CDoneReclaims = 0
    const r10CDoneMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r10CDoneReclaims += 1 },
    })
    r10CDoneMon.evaluate(r10CDoneSnap, 1_000)
    r10CDoneMon.evaluate({ ...r10CDoneSnap, revision: 154 }, 3_000)
    r10CDoneMon.evaluate({ ...r10CDoneSnap, revision: 155 }, 5_000)
    assert.equal(r10CDoneReclaims, 1, 'R10 #1 positive: once C finishes, reclaim fires (1)')

    // Steward R10 Blocker (2): replaying an identical pre-cut PLANNER_RESPONSE (same ID & step_index, NO executor ACTIVE)
    // after a certain cut MUST be idempotent (waiting, reclaim=1), whereas a real executor ACTIVE still restores working/reclaim=0.
    const r10ReplayPlannerSteps: Record<string, unknown>[] = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r10-rep', name: 'read_file', arguments: { Path: '/repo/rep.ts' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r10-rep', name: 'read_file', arguments: { Path: '/repo/rep.ts' } }] },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${r10ReplayPlannerSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r10RepSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 156 })!
    assert.equal(r10RepSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R10 #2: replayed pre-cut PLANNER declaration must be idempotent (waiting)')
    let r10RepReclaims = 0
    const r10RepMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r10RepReclaims += 1 },
    })
    r10RepMon.evaluate(r10RepSnap, 1_000)
    r10RepMon.evaluate({ ...r10RepSnap, revision: 157 }, 3_000)
    r10RepMon.evaluate({ ...r10RepSnap, revision: 158 }, 5_000)
    assert.equal(r10RepReclaims, 1, 'R10 #2: replayed pre-cut PLANNER declaration must NOT block stall reclaim')

    // Steward R11 Blocker (1): exact pre-cut PLANNER_RESPONSE replay placed (a) mid-batch between C and DONE(C)
    // and (b) at EOF after swarm_wait must BOTH be 100% idempotent (waiting, reclaim=1)
    const oldPlannerDecl = { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r11-a', name: 'read_file', arguments: { Path: '/repo/a.ts' } }] }
    const r11MidBatchReplay: Record<string, unknown>[] = [
      oldPlannerDecl,
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/c.ts' } }] },
      oldPlannerDecl,
      { step_index: 5, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'c done' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    const r11EofReplay: Record<string, unknown>[] = [
      oldPlannerDecl,
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
      oldPlannerDecl,
    ]
    for (const [label, seq, revBase] of [
      ['R11 mid-batch replay', r11MidBatchReplay, 160],
      ['R11 EOF replay', r11EofReplay, 164],
    ] as const) {
      await writeFile(workerTranscript, `${seq.map((s) => JSON.stringify(s)).join('\n')}\n`)
      const snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: revBase })!
      assert.equal(snap.members.find((m) => m.name === 'parser')!.status, 'waiting', `${label}: must match no-replay waiting`)
      let reclaims = 0
      const mon = new SwarmStallMonitor({
        stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
        onStallExhausted: () => { reclaims += 1 },
      })
      mon.evaluate(snap, 1_000)
      mon.evaluate({ ...snap, revision: revBase + 1 }, 3_000)
      mon.evaluate({ ...snap, revision: revBase + 2 }, 5_000)
      assert.equal(reclaims, 1, `${label}: must preserve deadlock reclaim (1)`)
    }

    // Steward R11 Blocker (2): restored pre-cut call A in current epoch is eligible for unambiguous unnamed DONE -> waiting/reclaim=1,
    // while ambiguous same-epoch A + unnamed C refuses to guess on unnamed DONE -> working/reclaim=0
    const r11SoleRestoredUnnamedDone: Record<string, unknown>[] = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r11-sole', name: 'read_file', arguments: { Path: '/repo/sole.ts' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 4, type: 'TOOL_CALL', tool_call_id: 'cid-r11-sole', tool_name: 'read_file', status: 'ACTIVE' },
      { step_index: 5, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'sole done' },
      { step_index: 6, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${r11SoleRestoredUnnamedDone.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r11SoleSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 168 })!
    assert.equal(r11SoleSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R11 #2 sole restored candidate must settle on unnamed DONE')
    let r11SoleReclaims = 0
    const r11SoleMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r11SoleReclaims += 1 },
    })
    r11SoleMon.evaluate(r11SoleSnap, 1_000)
    r11SoleMon.evaluate({ ...r11SoleSnap, revision: 169 }, 3_000)
    r11SoleMon.evaluate({ ...r11SoleSnap, revision: 170 }, 5_000)
    assert.equal(r11SoleReclaims, 1, 'R11 #2 sole restored candidate must restore reclaim (1)')

    const r11AmbiguousRestoredUnnamedDone: Record<string, unknown>[] = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r11-amb', name: 'read_file', arguments: { Path: '/repo/a.ts' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/c.ts' } }] },
      { step_index: 5, type: 'TOOL_CALL', tool_call_id: 'cid-r11-amb', tool_name: 'read_file', status: 'ACTIVE' },
      { step_index: 6, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'ambiguous done' },
      { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${r11AmbiguousRestoredUnnamedDone.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r11AmbSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 171 })!
    assert.equal(r11AmbSnap.members.find((m) => m.name === 'parser')!.status, 'working', 'R11 #2 ambiguous restored A + unnamed C must NOT guess on unnamed DONE')
    let r11AmbReclaims = 0
    const r11AmbMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r11AmbReclaims += 1 },
    })
    r11AmbMon.evaluate(r11AmbSnap, 1_000)
    r11AmbMon.evaluate({ ...r11AmbSnap, revision: 172 }, 3_000)
    r11AmbMon.evaluate({ ...r11AmbSnap, revision: 173 }, 5_000)
    assert.equal(r11AmbReclaims, 0, 'R11 #2 ambiguous restored A + unnamed C must trigger 0 reclaims')

    // Steward R12 Blocker (1): same step_index PLANNER_RESPONSE transitioning RUNNING -> DONE with unchanged tool_calls
    // updates status without opening a duplicate epoch or duplicating unnamed calls (waiting, reclaim=1)
    const r12StatusUpdateSteps: Record<string, unknown>[] = [
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'RUNNING', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/c.ts' } }] },
      { step_index: 5, type: 'TOOL_CALL', tool_call_id: 'cid-r12-c', tool_name: 'read_file', status: 'ACTIVE', arguments: { Path: '/repo/c.ts' } },
      { step_index: 4, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/c.ts' } }] },
      { step_index: 6, type: 'TOOL_RESULT', tool_call_id: 'cid-r12-c', tool_name: 'read_file', status: 'DONE', content: 'c done' },
      { step_index: 7, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
    ]
    await writeFile(workerTranscript, `${r12StatusUpdateSteps.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r12StatusSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 175 })!
    assert.equal(r12StatusSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R12 #1: RUNNING->DONE planner update must not duplicate call C')
    let r12StatusReclaims = 0
    const r12StatusMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r12StatusReclaims += 1 },
    })
    r12StatusMon.evaluate(r12StatusSnap, 1_000)
    r12StatusMon.evaluate({ ...r12StatusSnap, revision: 176 }, 3_000)
    r12StatusMon.evaluate({ ...r12StatusSnap, revision: 177 }, 5_000)
    assert.equal(r12StatusReclaims, 1, 'R12 #1: RUNNING->DONE planner update must preserve reclaim (1)')

    // Steward R12 Blocker (2): restored A reporting ACTIVE again in a NEW epoch (after intermediate swarm_wait)
    // registers idempotently in that new epoch: sole candidate settles on unnamed DONE (waiting/1), ambiguous A+C refuses to guess (working/0)
    const r12CrossEpochSole: Record<string, unknown>[] = [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ id: 'cid-r12-a', name: 'read_file', arguments: { Path: '/repo/a.ts' } }] },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
      { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      { step_index: 4, type: 'TOOL_CALL', tool_call_id: 'cid-r12-a', tool_name: 'read_file', status: 'ACTIVE' },
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 1 } }] },
      { step_index: 6, type: 'TOOL_CALL', tool_call_id: 'cid-r12-a', tool_name: 'read_file', status: 'ACTIVE' },
      { step_index: 7, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'a done' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] },
    ]
    await writeFile(workerTranscript, `${r12CrossEpochSole.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r12SoleSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 178 })!
    assert.equal(r12SoleSnap.members.find((m) => m.name === 'parser')!.status, 'waiting', 'R12 #2 sole: cross-epoch re-ACTIVE A settles on unnamed DONE')
    let r12SoleReclaims = 0
    const r12SoleMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r12SoleReclaims += 1 },
    })
    r12SoleMon.evaluate(r12SoleSnap, 1_000)
    r12SoleMon.evaluate({ ...r12SoleSnap, revision: 179 }, 3_000)
    r12SoleMon.evaluate({ ...r12SoleSnap, revision: 180 }, 5_000)
    assert.equal(r12SoleReclaims, 1, 'R12 #2 sole: settled cross-epoch A restores reclaim (1)')

    const r12CrossEpochAmb: Record<string, unknown>[] = [
      ...r12CrossEpochSole.slice(0, 4),
      { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', arguments: { Path: '/repo/c.ts' } }] },
      { step_index: 6, type: 'TOOL_CALL', tool_call_id: 'cid-r12-a', tool_name: 'read_file', status: 'ACTIVE' },
      { step_index: 7, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'amb done' },
      { step_index: 8, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] },
    ]
    await writeFile(workerTranscript, `${r12CrossEpochAmb.map((s) => JSON.stringify(s)).join('\n')}\n`)
    const r12AmbSnap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: 181 })!
    assert.equal(r12AmbSnap.members.find((m) => m.name === 'parser')!.status, 'working', 'R12 #2 ambiguous: cross-epoch re-ACTIVE A + unnamed C must NOT guess')
    let r12AmbReclaims = 0
    const r12AmbMon = new SwarmStallMonitor({
      stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
      onStallExhausted: () => { r12AmbReclaims += 1 },
    })
    r12AmbMon.evaluate(r12AmbSnap, 1_000)
    r12AmbMon.evaluate({ ...r12AmbSnap, revision: 182 }, 3_000)
    r12AmbMon.evaluate({ ...r12AmbSnap, revision: 183 }, 5_000)
    assert.equal(r12AmbReclaims, 0, 'R12 #2 ambiguous: must trigger 0 reclaims')

    // Steward R12 complexityDrift concern: restoring 32/64/128 same-name pre-cut calls in one epoch must stay O(N) (no N*(N+1)/2 bucket scans)
    const measureManySameNameRestores = (nCalls: number) => {
      const seq: Record<string, unknown>[] = [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: Array.from({ length: nCalls }, (_, k) => ({ id: `rest-${k}`, name: 'read_file', arguments: { Path: `/repo/r-${k}.ts` } })),
        },
        { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [], content: 'handoff' },
        { step_index: 3, type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] sender=system content=[swarm] wake' },
      ]
      let si = 4
      for (let k = 0; k < nCalls; k += 1) {
        seq.push({ step_index: si++, type: 'TOOL_CALL', tool_call_id: `rest-${k}`, tool_name: 'read_file', status: 'ACTIVE' })
      }
      seq.push({ step_index: si++, type: 'TOOL_RESULT', tool_name: 'read_file', status: 'DONE', content: 'amb' })
      resetTurnReductionCandidateVisitsForTests()
      assert.equal(findTurnStartIndex(seq), 2)
      return getTurnReductionMetricsForTests()
    }
    for (const n of [32, 64, 128] as const) {
      const m = measureManySameNameRestores(n)
      assert.ok(m.candidateVisits <= 4, `R12 same-name restores must reject ambiguity in O(1) (N=${n}, got=${m.candidateVisits})`)
    }

    // Steward R13 Blocker (boundaryIntegrity): once a PLANNER_RESPONSE at step_index reaches DONE
    // (both empty calls and swarm_wait calls), replaying the earlier RUNNING snapshot MUST be ignored (waiting, reclaim=1)
    for (const [label, calls, revBase] of [
      ['R13 empty-calls RUNNING->DONE->replay RUNNING', [], 190],
      ['R13 swarm_wait RUNNING->DONE->replay RUNNING', [{ name: 'swarm_wait', arguments: { since: 1 } }], 198],
    ] as const) {
      const runningStep = { step_index: 10, type: 'PLANNER_RESPONSE', status: 'RUNNING', tool_calls: calls }
      const doneStep = { step_index: 10, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: calls }
      for (const [withReplay, offset] of [[false, 0], [true, 4]] as const) {
        const seq = withReplay ? [runningStep, doneStep, runningStep] : [runningStep, doneStep]
        await writeFile(workerTranscript, `${seq.map((s) => JSON.stringify(s)).join('\n')}\n`)
        const snap = readAntigravitySwarmSnapshot({ brainDir, conversationId: COORD_CONV, phase: 'running', revision: revBase + offset })!
        assert.equal(snap.members.find((m) => m.name === 'parser')!.status, 'waiting', `${label} replay=${withReplay}: must stay waiting`)
        let reclaims = 0
        const mon = new SwarmStallMonitor({
          stallThresholdMs: 1_000, retryCooldownMs: 1_000, exhaustedGraceMs: 1_000, maxAlerts: 1,
          onStallExhausted: () => { reclaims += 1 },
        })
        mon.evaluate(snap, 1_000)
        mon.evaluate({ ...snap, revision: revBase + offset + 1 }, 3_000)
        mon.evaluate({ ...snap, revision: revBase + offset + 2 }, 5_000)
        assert.equal(reclaims, 1, `${label} replay=${withReplay}: must preserve deadlock reclaim (1)`)
      }
    }
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-945: skips fork:"coordinator" ghost swarm dirs, caches unchanged transcript tails by (size, mtimeMs), and converges/cleans orphan worktrees on turn end', async () => {
  const { execFileSync } = await import('node:child_process')
  const { reconcileAndCleanupNativeSwarmOnTurnEnd } = await import('../engine/antigravitySwarmConcurrency.js')
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-agy-swarm-945-'))
  const repoDir = await mkdtemp(path.join(tmpdir(), 'oc-agy-repo-945-'))
  try {
    await writeSwarmFixture(brainDir)

    // 1. Ghost directory cloned into WORKER_CONV via fork:"coordinator" (both un-rewritten and rewritten swarm_id)
    const ghostSwarmDir = path.join(brainDir, WORKER_CONV, '.system_generated', 'swarm')
    await mkdir(ghostSwarmDir, { recursive: true })
    await writeFile(
      path.join(ghostSwarmDir, 'members.json'),
      JSON.stringify({
        swarm_id: WORKER_CONV,
        title: 'Cloned Ghost Swarm',
        members: {
          coordinator: { conversation_id: WORKER_CONV, role: 'coordinator', killed: false },
        },
      }),
    )
    await writeFile(
      path.join(ghostSwarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', channel: 'main', text: 'ghost' })}\n`,
    )

    assert.equal(
      readAntigravitySwarmSnapshot({
        brainDir,
        conversationId: WORKER_CONV,
        phase: 'running',
        revision: 1,
      }),
      null,
      'child worker conversation registered under parent coordinator MUST be skipped as a ghost swarm dir',
    )
    const parentSnap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 1,
    })
    assert.ok(parentSnap, 'real parent coordinator swarm snapshot must still load normally')

    // 2. Watcher (dev, ino, size, mtimeMs) tail cache avoids re-reading/re-parsing unchanged sleeping members
    const coordLogDir = path.join(brainDir, COORD_CONV, '.system_generated', 'logs')
    await mkdir(coordLogDir, { recursive: true })
    await writeFile(
      path.join(coordLogDir, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] })}\n`,
    )
    await writeFile(
      path.join(brainDir, WORKER_CONV, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] })}\n`,
    )
    await writeFile(
      path.join(brainDir, VERIFIER_CONV, '.system_generated', 'logs', 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', arguments: { since: 2 } }] })}\n`,
    )

    let fakeNow = 10_000
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 1_000,
      activityThrottleMs: 0,
      now: () => fakeNow,
      onSnapshot: () => {},
    })
    watcher.start()
    const statsAfterStart = watcher.tailCacheStats()
    assert.equal(statsAfterStart.misses, 3)
    assert.equal(statsAfterStart.hits, 0)

    // Append a board post without touching any member transcript -> all 3 sleeping members MUST hit tailCache!
    const boardPath = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm', 'board.jsonl')
    fakeNow += 1_000
    await writeFile(
      boardPath,
      `${readFileSync(boardPath, 'utf8')}${JSON.stringify({ seq: 99, agent: 'coordinator', channel: 'main', kind: 'brief', text: '@parser check' })}\n`,
    )
    watcher.kick()
    const statsAfterBoardOnly = watcher.tailCacheStats()
    assert.equal(statsAfterBoardOnly.misses, 3, 'unchanged member transcripts must not miss tail cache')
    assert.ok(statsAfterBoardOnly.hits >= 3, `expected >=3 tail cache hits, got ${statsAfterBoardOnly.hits}`)
    watcher.stop()

    // 3. Turn-end orphan convergence (RUNNING/WAITING -> STOPPED), transient .tsbuildinfo/lease.db ignore, and preservedDirtyWorktrees
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' })
    await writeFile(path.join(repoDir, 'README.md'), '# test\n')
    execFileSync('git', ['-C', repoDir, 'add', 'README.md'], { stdio: 'ignore' })
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { stdio: 'ignore' })

    const prefix = COORD_CONV.slice(0, 8)
    const wtBase = path.join(repoDir, '.oc-swarm-worktrees')
    await mkdir(wtBase, { recursive: true })
    const wtTransient = path.join(wtBase, `${prefix}-parser`)
    const wtDirty = path.join(wtBase, `${prefix}-verifier`)
    execFileSync(
      'git',
      ['-C', repoDir, 'worktree', 'add', '-b', `swarm/${prefix}-parser`, wtTransient, 'HEAD'],
      { stdio: 'ignore' },
    )
    execFileSync(
      'git',
      ['-C', repoDir, 'worktree', 'add', '-b', `swarm/${prefix}-verifier`, wtDirty, 'HEAD'],
      { stdio: 'ignore' },
    )

    // Populate approved untracked .tsbuildinfo files in wtTransient (B03: non-transient files like lease.db are preserved), and real uncommitted work in wtDirty
    await writeFile(path.join(wtTransient, 'tsconfig.tsbuildinfo'), '{"version":"5.0"}')
    await mkdir(path.join(wtTransient, 'packages', 'gateway'), { recursive: true })
    await writeFile(path.join(wtTransient, 'packages', 'gateway', 'tsconfig.tsbuildinfo'), '{"version":"5.0"}')
    await writeFile(path.join(wtDirty, 'unmerged-feature.ts'), 'export const x = 1\n')

    const membersPath = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm', 'members.json')
    await writeFile(
      membersPath,
      JSON.stringify({
        title: '收口清理测试',
        members: {
          coordinator: {
            conversation_id: COORD_CONV,
            role: 'coordinator',
            phase: 'RUNNING',
            desired_state: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
          },
          parser: {
            conversation_id: WORKER_CONV,
            role: 'worker',
            phase: 'RUNNING',
            desired_state: 'RUNNING',
            wake_mode: 'working',
            killed: false,
            workspace_mode: 'branch',
            workspace: wtTransient,
          },
          verifier: {
            conversation_id: VERIFIER_CONV,
            role: 'verifier',
            phase: 'WAITING',
            desired_state: 'RUNNING',
            wake_mode: 'mentions',
            killed: false,
            workspace_mode: 'branch',
            workspace: wtDirty,
          },
        },
      }),
    )

    const cleanup1 = reconcileAndCleanupNativeSwarmOnTurnEnd(brainDir, COORD_CONV, repoDir)
    assert.deepEqual(cleanup1.reconciledMembers.sort(), ['parser', 'verifier'])
    assert.equal(existsSync(wtTransient), false, 'clean worktree with only .tsbuildinfo/lease.db must be removed')
    assert.equal(existsSync(wtDirty), true, 'dirty worktree with real source edits must be preserved')
    assert.deepEqual(cleanup1.preservedDirtyWorktrees, [`${prefix}-verifier`])

    const updatedRoster = JSON.parse(readFileSync(membersPath, 'utf8')) as {
      members: Record<string, { phase: string; desired_state: string; wake_mode: string }>
    }
    assert.equal(updatedRoster.members.parser?.phase, 'STOPPED')
    assert.equal(updatedRoster.members.parser?.desired_state, 'STOPPED')
    assert.equal(updatedRoster.members.parser?.wake_mode, 'mentions')
    assert.equal(updatedRoster.members.verifier?.phase, 'STOPPED')

    // Idempotent second invocation does zero redundant member mutations
    const cleanup2 = reconcileAndCleanupNativeSwarmOnTurnEnd(brainDir, COORD_CONV, repoDir)
    assert.deepEqual(cleanup2.reconciledMembers, [])
    assert.deepEqual(cleanup2.preservedDirtyWorktrees, [`${prefix}-verifier`])
  } finally {
    await rm(brainDir, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
  }
})

test('OCV5-1018: killed member cancellation ERROR does not trigger false failed, and remote sequential TOOL_CALL ACTIVE ending in swarm_wait does not stick on Bash/working', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-1018-'))
  try {
    const swarmDir = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm')
    const coordLogs = path.join(brainDir, COORD_CONV, '.system_generated', 'logs')
    const killedLogs = path.join(brainDir, WORKER_CONV, '.system_generated', 'logs')
    const phaseKilledLogs = path.join(brainDir, VERIFIER_CONV, '.system_generated', 'logs')
    const activeWorkerConv = '55555555-6666-4777-8888-999999999999'
    const failedWorkerConv = '66666666-7777-4888-8999-aaaaaaaaaaaa'
    const activeWorkerLogs = path.join(brainDir, activeWorkerConv, '.system_generated', 'logs')
    const failedWorkerLogs = path.join(brainDir, failedWorkerConv, '.system_generated', 'logs')
    await Promise.all([
      mkdir(swarmDir, { recursive: true }),
      mkdir(coordLogs, { recursive: true }),
      mkdir(killedLogs, { recursive: true }),
      mkdir(phaseKilledLogs, { recursive: true }),
      mkdir(activeWorkerLogs, { recursive: true }),
      mkdir(failedWorkerLogs, { recursive: true }),
    ])

    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({
        title: 'OCV5-1018 远端遥测回归',
        runtime: 'remote',
        members: {
          coordinator: {
            conversation_id: COORD_CONV,
            role: 'coordinator',
            phase: 'WAITING',
            wake_mode: 'mentions',
            last_read_seq: 4,
            killed: false,
            workspace: { mode: 'inherit' },
          },
          'author-audit': {
            conversation_id: WORKER_CONV,
            role: 'verifier',
            phase: 'KILLED',
            wake_mode: 'mentions',
            last_read_seq: 2,
            killed: true,
            workspace: { mode: 'inherit' },
          },
          'phase-killed-only': {
            conversation_id: VERIFIER_CONV,
            role: 'worker',
            phase: 'KILLED',
            wake_mode: 'mentions',
            last_read_seq: 1,
            killed: false,
            workspace: { mode: 'inherit' },
          },
          'active-worker': {
            conversation_id: activeWorkerConv,
            role: 'worker',
            phase: 'RUNNING',
            wake_mode: 'mentions',
            last_read_seq: 4,
            killed: false,
            workspace: { mode: 'share' },
          },
          'real-failed-worker': {
            conversation_id: failedWorkerConv,
            role: 'worker',
            phase: 'WAITING',
            wake_mode: 'mentions',
            last_read_seq: 4,
            killed: false,
            workspace: { mode: 'share' },
          },
        },
      }),
    )

    // 1. Exact production coordinator transcript from s-0a1adedfa307fd39:
    //    append-only TOOL_CALL status:"ACTIVE" without DONE/TOOL_RESULT, ending in ExecuteExtraTool(swarm_wait) + swarm_wait
    const coordTranscript = `${[
      JSON.stringify({
        step_index: 88,
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        tool_calls: [{ name: 'ExecuteExtraTool', arguments: { params: { action: 'status' }, tool_name: 'mcp__openclaude-memory__swarm' } }],
      }),
      JSON.stringify({
        step_index: 89,
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        tool_calls: [{ name: 'swarm', arguments: { action: 'status' } }],
      }),
      JSON.stringify({
        step_index: 90,
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        tool_calls: [{ name: 'Bash', arguments: { command: "host 'git status'" } }],
      }),
      JSON.stringify({
        step_index: 91,
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        tool_calls: [{ name: 'ExecuteExtraTool', arguments: { params: { since: 4 }, tool_name: 'mcp__openclaude-memory__swarm_wait' } }],
      }),
      JSON.stringify({
        step_index: 92,
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        tool_calls: [{ name: 'swarm_wait', arguments: { since: 4 } }],
      }),
    ].join('\n')}\n`
    await writeFile(path.join(coordLogs, 'transcript.jsonl'), coordTranscript)

    // 2. Killed worker with cancellation ERROR at tail (as emitted by swarm kill cancelling in-flight turn)
    await writeFile(
      path.join(killedLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 2, type: 'TOOL_CALL', status: 'ACTIVE', tool_calls: [{ name: 'Bash', arguments: { command: 'npm test' } }] }),
        JSON.stringify({ step_index: 3, type: 'ERROR', status: 'ERROR', content: 'Turn cancelled by user' }),
      ].join('\n')}\n`,
    )
    // Member with phase=KILLED (killed flag false) and aborted error
    await writeFile(
      path.join(phaseKilledLogs, 'transcript.jsonl'),
      `${JSON.stringify({ step_index: 1, type: 'ERROR', status: 'ERROR', content: 'aborted' })}\n`,
    )

    // 3. Active remote worker still running Bash after an earlier swarm status call
    await writeFile(
      path.join(activeWorkerLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 1, type: 'TOOL_CALL', status: 'ACTIVE', tool_calls: [{ name: 'swarm', arguments: { action: 'status' } }] }),
        JSON.stringify({ step_index: 2, type: 'TOOL_CALL', status: 'ACTIVE', tool_calls: [{ name: 'Bash', arguments: { command: 'npx tsx --test' } }] }),
      ].join('\n')}\n`,
    )

    // 4. Non-killed remote worker with a genuine failure after a Bash tool call must still surface failed=true
    await writeFile(
      path.join(failedWorkerLogs, 'transcript.jsonl'),
      `${[
        JSON.stringify({ step_index: 1, type: 'TOOL_CALL', status: 'ACTIVE', tool_calls: [{ name: 'Bash', arguments: { command: 'git diff' } }] }),
        JSON.stringify({ step_index: 2, type: 'ERROR', status: 'ERROR', content: 'quota exceeded' }),
      ].join('\n')}\n`,
    )

    const snap = readAntigravitySwarmSnapshot({
      brainDir,
      conversationId: COORD_CONV,
      phase: 'running',
      revision: 1,
      now: 10_000,
    })
    assert.ok(snap)

    const coord = snap.members.find((m) => m.name === 'coordinator')!
    assert.equal(coord.status, 'waiting', 'remote coordinator at swarm_wait must not stick in working')
    assert.equal(coord.activity, '等待讨论板消息')
    assert.equal(coord.waitingOnBoard, true)

    const killed = snap.members.find((m) => m.name === 'author-audit')!
    assert.equal(killed.status, 'killed')
    assert.equal(killed.activity, '已回收')
    assert.equal(killed.failed, undefined, 'killed member with Turn cancelled by user must NOT set failed=true')
    assert.equal(killed.lastError, undefined, 'killed member must NOT carry misleading lastError')
    assert.equal(killed.unreadCount, 0)

    const phaseKilled = snap.members.find((m) => m.name === 'phase-killed-only')!
    assert.equal(phaseKilled.status, 'killed')
    assert.equal(phaseKilled.activity, '已回收')
    assert.equal(phaseKilled.failed, undefined)
    assert.equal(phaseKilled.lastError, undefined)

    const active = snap.members.find((m) => m.name === 'active-worker')!
    assert.equal(active.status, 'working')
    assert.equal(active.activity, '执行 Bash', 'active remote worker should reflect latest sequential tool call')

    const realFailed = snap.members.find((m) => m.name === 'real-failed-worker')!
    assert.equal(realFailed.status, 'waiting')
    assert.equal(realFailed.failed, true, 'genuine non-cancellation error on live member must still surface failed=true')
    assert.equal(realFailed.lastError, 'quota exceeded')

    // 5. Direct parseMemberTranscriptTail with ExecuteExtraTool(swarm_wait) as the LAST step (no raw swarm_wait after it)
    const executeExtraWaitOnly = `${[
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', status: 'DONE' }),
      JSON.stringify({ step_index: 2, type: 'TOOL_CALL', status: 'ACTIVE', tool_calls: [{ name: 'Bash', arguments: { command: 'ls' } }] }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', usage: { input_tokens: 100, output_tokens: 20 } }),
      JSON.stringify({
        step_index: 4,
        type: 'TOOL_CALL',
        status: 'ACTIVE',
        tool_calls: [{ name: 'ExecuteExtraTool', arguments: { params: { since: 4 }, tool_name: 'mcp__openclaude-memory__swarm_wait' } }],
      }),
    ].join('\n')}\n`
    const parsedExtraWait = parseMemberTranscriptTail(executeExtraWaitOnly)
    assert.equal(parsedExtraWait.status, 'waiting')
    assert.equal(parsedExtraWait.activity, '等待讨论板消息')
    assert.equal(parsedExtraWait.waitingOnBoard, true)
    assert.equal(parsedExtraWait.hasActiveNonWaitTool, undefined)

    // 6. Anti-fake-sleep contract preserved: same-batch PLANNER_RESPONSE [run_command, ExecuteExtraTool(swarm_wait)]
    //    MUST still stay working + hasActiveNonWaitTool=true + waitingOnBoard=false!
    const concurrentBatchWithExtraWait = `${[
      JSON.stringify({
        step_index: 0,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'python3 train.py' } },
          { name: 'ExecuteExtraTool', arguments: { params: { since: 1 }, tool_name: 'mcp__openclaude-memory__swarm_wait' } },
        ],
      }),
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', content: 'Waiting...' }),
    ].join('\n')}\n`
    const parsedConcurrent = parseMemberTranscriptTail(concurrentBatchWithExtraWait)
    assert.equal(parsedConcurrent.status, 'working', 'same-batch concurrent run_command + swarm_wait must stay working')
    assert.equal(parsedConcurrent.hasActiveNonWaitTool, true)
    assert.equal(parsedConcurrent.waitingOnBoard, false)
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

test('OCV5-1033: isSwarmActivatingToolCall ignores read-only swarm queries across native, MCP, and ExecuteExtraTool calls', () => {
  // Read-only inspections must never activate a dormant SwarmBoard
  assert.equal(isSwarmActivatingToolCall('swarm', { action: 'status' }), false)
  assert.equal(isSwarmActivatingToolCall('swarm', { action: ' STATUS ' }), false)
  assert.equal(isSwarmActivatingToolCall('swarm', { action: 'models' }), false)
  assert.equal(isSwarmActivatingToolCall('swarm', {}), false)
  assert.equal(isSwarmActivatingToolCall('swarm', undefined), false)
  assert.equal(isSwarmActivatingToolCall('read_board', { since: 0 }), false)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__swarm', { action: 'status' }), false)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__swarm', { action: 'models' }), false)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__swarm', { action: 'channel' }), false)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__swarm', { action: 'channel', op: 'list' }), false)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__read_board', { since: 0 }), false)
  assert.equal(isSwarmActivatingToolCall('swarm', JSON.stringify({ action: 'status' })), false)
  assert.equal(
    isSwarmActivatingToolCall('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__swarm',
      arguments: { action: 'status' },
    }),
    false,
  )
  assert.equal(isSwarmActivatingToolCall('Bash', { command: 'ls' }), false)

  // Mutating / active coordination calls must activate
  assert.equal(isSwarmActivatingToolCall('swarm', { action: 'add', name: 'scout', brief: 'check' }), true)
  assert.equal(isSwarmActivatingToolCall('swarm', { action: 'title', title: 'New Task' }), true)
  assert.equal(isSwarmActivatingToolCall('swarm', { action: 'model', name: 'scout', model: 'm' }), true)
  assert.equal(isSwarmActivatingToolCall('swarm', { action: 'kill', name: 'scout' }), true)
  assert.equal(isSwarmActivatingToolCall('post_message', { text: '@scout go' }), true)
  assert.equal(isSwarmActivatingToolCall('swarm_wait', { since: 1 }), true)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__swarm', { action: 'add', name: 'w' }), true)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__swarm', { action: 'channel', op: 'create', channel: 'ui' }), true)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__post_message', { text: 'hi' }), true)
  assert.equal(isSwarmActivatingToolCall('mcp__openclaude-memory__swarm_wait', { since: 2 }), true)
  assert.equal(isSwarmActivatingToolCall('swarm', JSON.stringify({ action: 'title', title: 'JSON string args' })), true)
  assert.equal(
    isSwarmActivatingToolCall('ExecuteExtraTool', {
      tool_name: 'mcp__openclaude-memory__swarm',
      arguments: { action: 'add', name: 'w', brief: 'go' },
    }),
    true,
  )
})

test('OCV5-1033: dormant all-killed historical SwarmBoard is not resurrected by read-only stream steps or unchanged activateTurnSwarm, but activates on real new swarm writes', async () => {
  const brainDir = await mkdtemp(path.join(tmpdir(), 'oc-swarm-ocv5-1033-'))
  try {
    const swarmDir = path.join(brainDir, COORD_CONV, '.system_generated', 'swarm')
    await mkdir(swarmDir, { recursive: true })
    const oldMembers = {
      title: 'MATLAB V5 瘦身重构与 30/30 封版',
      members: {
        coordinator: { conversation_id: COORD_CONV, role: 'coordinator', model: 'MODEL_PLACEHOLDER_M1' },
        'matlab-1': { conversation_id: WORKER_CONV, role: 'worker', phase: 'KILLED', killed: true },
        'matlab-2': { conversation_id: VERIFIER_CONV, role: 'worker', phase: 'KILLED', killed: true },
      },
    }
    await writeFile(path.join(swarmDir, 'members.json'), JSON.stringify(oldMembers), 'utf8')
    await writeFile(
      path.join(swarmDir, 'board.jsonl'),
      `${JSON.stringify({ seq: 1, agent: 'coordinator', text: '[done] MATLAB 封版完成', time: '2026-12-04T09:36:00Z' })}\n`,
      'utf8',
    )

    // Part A: Watcher-level guard — activateTurnSwarm() on dormant all-killed baseline
    // without disk mutation must NOT emit or mark turnActive.
    const emittedWatcher: SwarmSnapshot[] = []
    const watcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emittedWatcher.push(snap),
    })
    watcher.start()
    watcher.activateTurnSwarm()
    assert.equal(emittedWatcher.length, 0, 'all-killed historical board must not be resurrected without disk change')
    assert.equal(watcher.hasTurnActivity(), false)
    assert.equal(watcher.stopAndReadFinal('completed'), null)

    // Part B: Real streamProtocol path — resumed turn invokes read-only swarm(status),
    // swarm(models), and read_board. Must emit zero swarm snapshots and persist nothing.
    const emittedStream: SwarmSnapshot[] = []
    const streamWatcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emittedStream.push(snap),
    })
    streamWatcher.start()
    const makeCtx = (w: AntigravitySwarmWatcher): TurnContext =>
      ({
        terminal: false,
        abandoned: false,
        stdoutEvents: 0,
        stepEvents: 0,
        conversationId: COORD_CONV,
        requestedConversationId: COORD_CONV,
        resumedLaunch: true,
        nativeBinding: { baseline: 10 },
        firstOwnStepIndex: null,
        lastWasText: false,
        sawOutput: false,
        trailingErrorStep: false,
        trailingErrorDetail: null,
        tools: new Map(),
        toolStartedAt: new Map(),
        pendingToolIds: new Set(),
        boundedFileToolStartedAt: new Map(),
        swarmWatcher: w,
        params: {
          onEvent: () => {},
          toolUseIdToName: new Map(),
        },
        timing: { once: () => {} },
      }) as unknown as TurnContext
    const host = {
      sessionKey: 'agent:main:webchat:dm:ocv5-1033-test',
      ensureSwarmWatcher: () => {},
      emitAdapterEvent: () => {},
    } as unknown as AntigravityStreamHost

    const ctx = makeCtx(streamWatcher)
    handleAntigravityLine(
      ctx,
      JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: COORD_CONV, step_index: 11, step_type: 'user_input', state: 'DONE' },
      }),
      host,
    )
    for (const [idx, toolInfo] of [
      [12, { name: 'swarm', parameters: { action: 'status' }, output: 'matlab-1: killed\nmatlab-2: killed' }],
      [13, { name: 'swarm', parameters: { action: 'models' }, output: 'gemini-4-neon-high' }],
      [14, { name: 'read_board', parameters: { since: 0 }, output: '#1 [done]' }],
    ] as const) {
      handleAntigravityLine(
        ctx,
        JSON.stringify({
          event: 'step_update',
          step_update: { conversation_id: COORD_CONV, step_index: idx, step_type: 'tool', state: 'ACTIVE', tool_info: { name: toolInfo.name, parameters: toolInfo.parameters } },
        }),
        host,
      )
      handleAntigravityLine(
        ctx,
        JSON.stringify({
          event: 'step_update',
          step_update: { conversation_id: COORD_CONV, step_index: idx, step_type: 'tool', state: 'DONE', tool_info: toolInfo },
        }),
        host,
      )
    }
    assert.equal(emittedStream.length, 0, 'read-only swarm calls in resumed turn must never emit stale SwarmBoard')
    assert.equal(streamWatcher.hasTurnActivity(), false)
    assert.equal(streamWatcher.stopAndReadFinal('completed'), null)

    // Part C: Same resumed turn now actually starts a NEW swarm via swarm(title) + disk write.
    // On ACTIVE (before disk write), stale MATLAB board must NOT flash; on DONE (after disk write),
    // the new PPT board emits cleanly.
    const emittedNew: SwarmSnapshot[] = []
    const newWatcher = new AntigravitySwarmWatcher({
      brainDir,
      conversationId: COORD_CONV,
      pollMs: 60_000,
      seedBaselineOnStart: true,
      onSnapshot: (snap) => emittedNew.push(snap),
    })
    newWatcher.start()
    const ctx2 = makeCtx(newWatcher)
    handleAntigravityLine(
      ctx2,
      JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: COORD_CONV, step_index: 11, step_type: 'user_input', state: 'DONE' },
      }),
      host,
    )
    handleAntigravityLine(
      ctx2,
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: COORD_CONV,
          step_index: 12,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_info: { name: 'swarm', parameters: { action: 'title', title: 'PPT 终稿润色' } },
        },
      }),
      host,
    )
    assert.equal(emittedNew.length, 0, 'stale all-killed MATLAB board must not flash before disk update lands')

    await writeFile(
      path.join(swarmDir, 'members.json'),
      JSON.stringify({ ...oldMembers, title: 'PPT 终稿润色' }),
      'utf8',
    )
    handleAntigravityLine(
      ctx2,
      JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: COORD_CONV,
          step_index: 12,
          step_type: 'tool',
          state: 'DONE',
          tool_info: { name: 'swarm', parameters: { action: 'title', title: 'PPT 终稿润色' }, output: 'ok' },
        },
      }),
      host,
    )
    assert.equal(emittedNew.length, 1, 'real swarm title update must emit the fresh board immediately')
    assert.equal(emittedNew[0]!.title, 'PPT 终稿润色')
    assert.equal(newWatcher.hasTurnActivity(), true)
    const finalNew = newWatcher.stopAndReadFinal('completed')
    assert.ok(finalNew)
    assert.equal(finalNew.title, 'PPT 终稿润色')
  } finally {
    await rm(brainDir, { recursive: true, force: true })
  }
})

