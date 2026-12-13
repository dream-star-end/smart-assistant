import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { ASSISTANT_SESSIONS_INTERNAL_PATH, type SysAssistantInflight } from '@openclaude/protocol'
import { RoundtableManager, setDefaultRoundtableManager } from '../../roundtable/roundtableManager.js'
import { DecisionRouter } from '../decisionRouter.js'
import { broadcastAssistantInflightToWsClients, createInflightPushEmitter } from '../inflightPush.js'
import {
  clearAssistantWorkerMilestone,
  getAssistantWorkerMilestone,
  recordAssistantWorkerMilestone,
} from '../liveMilestone.js'
import {
  assistantUserIdCandidates,
  buildAssistantRoutesIo,
  sameAssistantUserId,
} from '../runtime.js'

describe('assistant runtime container userId normalization (OCV5-1248 P0-2)', () => {
  const dirs: string[] = []
  afterEach(() => {
    while (dirs.length) {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    }
  })

  it('sameAssistantUserId & assistantUserIdCandidates equate bare UID and c:UID while isolating distinct users', () => {
    assert.equal(sameAssistantUserId('2506', 'c:2506'), true)
    assert.equal(sameAssistantUserId('c:2506', '2506'), true)
    assert.equal(sameAssistantUserId('2506', '2506'), true)
    assert.equal(sameAssistantUserId('2506', 'c:2507'), false)
    assert.equal(sameAssistantUserId('c:2506', '2507'), false)
    assert.equal(sameAssistantUserId('u1', 'c:u1'), false)
    assert.equal(sameAssistantUserId(undefined, '2506'), false)
    assert.deepEqual(assistantUserIdCandidates('2506'), ['2506', 'c:2506'])
    assert.deepEqual(assistantUserIdCandidates('c:2506'), ['c:2506', '2506'])
    assert.deepEqual(assistantUserIdCandidates('default'), ['default'])
  })

  it('workers(), owner(), and cancel() match c:<uid> live jobs, surface rows, and WS sessions for container uid', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-assistant-runtime-'))
    dirs.push(dir)
    const primaryId = 'web-assistant-p2506'
    const primaryKey = `agent:main:webchat:dm:${primaryId}`
    const otherPrimaryKey = 'agent:main:webchat:dm:web-assistant-p2507'

    const surfaceRows = [
      {
        jobId: 'dlg-own-1',
        sessionId: primaryId,
        parentSessionKey: primaryKey,
        userId: 'c:2506',
        agentId: 'main',
        title: '调研对比',
        goal: '调研对比',
        state: 'running' as const,
        liveHint: '正在调研中',
        createdAt: 1000,
        updatedAt: 2000,
      },
      {
        jobId: 'dlg-other-2',
        sessionId: 'web-assistant-p2507',
        parentSessionKey: otherPrimaryKey,
        userId: 'c:2507',
        agentId: 'main',
        title: '他人任务',
        goal: '他人任务',
        state: 'running' as const,
        liveHint: 'running',
        createdAt: 1000,
        updatedAt: 2000,
      },
    ]

    const liveJobs = [
      {
        id: 'dlg-own-1',
        agentId: 'main',
        parentSessionKey: primaryKey,
        callbackOriginUserId: 'c:2506',
        state: 'running' as const,
        createdAt: 1000,
        lastActivityAt: 2500,
      },
      {
        id: 'dlg-own-jobstore-only',
        agentId: 'coding-assistant',
        parentSessionKey: primaryKey,
        callbackOriginUserId: 'c:2506',
        state: 'queued' as const,
        createdAt: 1500,
        lastActivityAt: 2600,
      },
      {
        id: 'dlg-other-2',
        agentId: 'main',
        parentSessionKey: primaryKey,
        callbackOriginUserId: 'c:2507',
        state: 'running' as const,
        createdAt: 1000,
        lastActivityAt: 2500,
      },
    ]

    const cancelled: string[] = []
    const sessions = new Map<string, any>([
      [
        primaryKey,
        {
          sessionKey: primaryKey,
          userId: 'c:2506',
          peerId: primaryId,
          channel: 'webchat',
          agentId: 'main',
        },
      ],
    ])

    const gw = {
      log: { warn() {} },
      sessions: {
        sessions,
        getByKey: (k: string) => sessions.get(k),
      },
      readBody: async () => '{}',
      sendJson() {},
      getUserId: () => 'default',
      _ensureDelegateInflightSurface: () => ({
        writeFailures: 0,
        listForSessionId: (sid: string, opts: { userId?: string }) => ({
          items: surfaceRows.filter(
            (r) => r.sessionId === sid && (!opts.userId || r.userId === opts.userId),
          ),
          nextCursor: null,
          truncated: false,
        }),
        get: (jobId: string) => surfaceRows.find((r) => r.jobId === jobId),
      }),
      _ensureDelegateJobStore: () => ({
        listNonTerminal: () => liveJobs,
        snapshotOf: (jobId: string) => liveJobs.find((j) => j.id === jobId),
      }),
      _delegateCancelHost: () => ({
        cancelDelegateJob: (jobId: string) => {
          cancelled.push(jobId)
          return { ok: true, status: 200, cancelled: true }
        },
        _ensureDelegateJobStore: () => ({
          snapshotOf: (jobId: string) => liveJobs.find((j) => j.id === jobId),
          markCancelled: () => ({ state: 'cancelled' }),
        }),
        _ensureDelegateInflightSurface: () => ({
          get: (jobId: string) => surfaceRows.find((r) => r.jobId === jobId),
          markTerminal: () => {},
        }),
        delegateAbortControllers: new Map(),
        abortDelegateRun: () => true,
        sessions: { sessions, getByKey: (k: string) => sessions.get(k) },
        log: { info() {}, warn() {} },
      }),
    }

    const io = buildAssistantRoutesIo(gw as any, {
      uid: '2506',
      dbPath: join(dir, 'assistant-inbox.db'),
      router: Promise.resolve(new DecisionRouter({ enabled: false })),
      port: () => 18789,
      replay: async () => ({ kind: 'injected' as const }),
      sendLocal: async () => ({ kind: 'injected' as const }),
    })

    io.inbox.setPrimarySession({
      userId: '2506',
      sessionId: primaryId,
      agentId: 'main',
      title: '个人助理',
    })

    // owner() resolves both via primary session & c:2506 WS session
    const owned = await io.owner('2506', primaryId)
    assert.deepEqual(owned, { sessionId: primaryId, agentId: 'main' })

    // workers('2506') must include both surface c:2506 job and jobstore-only c:2506 job, excluding c:2507
    const { items } = await io.workers('2506')
    const ids = items.map((i) => i.jobId).sort()
    assert.deepEqual(ids, ['dlg-own-1', 'dlg-own-jobstore-only'])
    assert.equal(items.find((i) => i.jobId === 'dlg-own-1')?.title, '调研对比')
    assert.equal(items.find((i) => i.jobId === 'dlg-own-1')?.state, 'running')

    // cancel('2506', 'dlg-other-2') must still reject cross-tenant c:2507 with 404
    await assert.rejects(
      () => io.cancel('2506', 'dlg-other-2'),
      (err: any) => err?.status === 404 && err?.code === 'JOB_NOT_FOUND',
    )

    // P0-2: Live worker milestone overrides static phase/liveHint and clears on terminal
    recordAssistantWorkerMilestone('dlg-own-1', {
      phase: '自检核验中',
      liveHint: '正在运行测试与自检核验',
    })
    const withMilestone = await io.workers('2506')
    const own1 = withMilestone.items.find(i => i.jobId === 'dlg-own-1')
    assert.equal(own1?.phase, '自检核验中')
    assert.equal(own1?.liveHint, '正在运行测试与自检核验')
    io.onDelegateTerminal({
      id: 'dlg-own-1',
      agentId: 'main',
      parentSessionKey: primaryKey,
      callbackOriginUserId: 'c:2506',
      state: 'completed',
      result: { status: 200, body: { output: '完成' } },
    } as any)
    assert.equal(getAssistantWorkerMilestone('dlg-own-1'), undefined)
    clearAssistantWorkerMilestone('dlg-own-1')

    io.delivery?.stop()
    io.inbox.close()
  })

  it('P1-1: routes list/owner/peek/archive through Master internal endpoint when configured and falls back cleanly on error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-assistant-master-bridge-'))
    dirs.push(dir)
    const calls: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = []
    let failMaster = false
    const gw = {
      log: { warn() {} },
      sessions: { sessions: new Map(), getByKey: () => undefined },
      readBody: async () => '{}',
      sendJson() {},
      getUserId: () => '2506',
      _ensureDelegateInflightSurface: () => ({
        writeFailures: 0,
        listForSessionId: () => ({ items: [], nextCursor: null, truncated: false }),
        get: () => undefined,
      }),
      _ensureDelegateJobStore: () => ({ listNonTerminal: () => [], snapshotOf: () => undefined }),
    }
    const io = buildAssistantRoutesIo(gw as any, {
      uid: '2506',
      dbPath: join(dir, 'assistant-inbox.db'),
      router: Promise.resolve(new DecisionRouter({ enabled: false })),
      port: () => 18789,
      masterConfigProvider: () => ({
        baseUrl: 'http://127.0.0.1:18791',
        bearer: 'oc-v3.c1.secret',
      }),
      masterFetchImpl: async (url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
        calls.push({
          url: String(url),
          auth: new Headers(init?.headers).get('authorization'),
          body,
        })
        if (failMaster) return new Response('unavailable', { status: 503 })
        if (body.action === 'list') {
          return Response.json({
            ok: true,
            sessions: [
              {
                sessionId: 'web-master-1',
                agentId: 'coding-assistant',
                title: 'Master 工作台会话',
                archived: false,
                pinned: false,
                messageCount: 4,
                updatedAt: 5000,
              },
              {
                sessionId: 'web-assistant-hidden',
                agentId: 'main',
                title: '个人助理',
                archived: false,
                pinned: false,
                messageCount: 2,
                updatedAt: 6000,
              },
            ],
          })
        }
        if (body.action === 'owner') {
          return Response.json({
            ok: true,
            session: { sessionId: String(body.sessionId), agentId: 'coding-assistant' },
          })
        }
        if (body.action === 'peek') {
          return Response.json({
            ok: true,
            messages: [{ role: 'assistant', text: '来自 Master PG 的最新回复', ts: 5001 }],
          })
        }
        if (body.action === 'archive') {
          return Response.json({ ok: true })
        }
        return new Response('bad action', { status: 400 })
      },
      replay: async () => ({ kind: 'injected' as const }),
      sendLocal: async () => ({ kind: 'injected' as const }),
    })

    try {
      const sessions = await io.list('2506', false, 20)
      assert.equal(sessions.length, 1)
      assert.equal(sessions[0].sessionId, 'web-master-1')

      const ownerRes = await io.owner('2506', 'web-master-1')
      assert.deepEqual(ownerRes, { sessionId: 'web-master-1', agentId: 'coding-assistant' })

      const peekRes = await io.peek('2506', 'web-master-1', 5)
      assert.equal(peekRes.length, 1)

      await io.archive('2506', 'web-master-1', true)

      assert.equal(calls.length, 4)
      assert.ok(calls.every(c => c.url === `http://127.0.0.1:18791${ASSISTANT_SESSIONS_INTERNAL_PATH}`))
      assert.ok(calls.every(c => c.auth === 'Bearer oc-v3.c1.secret'))

      // Fallback when Master fails: primary session still resolves locally via inbox
      failMaster = true
      io.inbox.setPrimarySession({
        userId: '2506',
        sessionId: 'web-assistant-local-fb',
        agentId: 'main',
        title: '个人助理',
      })
      const localOwner = await io.owner('2506', 'web-assistant-local-fb')
      assert.deepEqual(localOwner, { sessionId: 'web-assistant-local-fb', agentId: 'main' })

      // Primary session archive is rejected with 403 and never falls back to local SQLite
      await assert.rejects(
        () => io.archive('2506', 'web-assistant-local-fb', true),
        (err: unknown) =>
          Boolean(err && typeof err === 'object' && (err as { status?: number }).status === 403),
      )

      // Container UID normalization: c:2506 collapses to bare ports.uid ('2506')
      assert.equal(io.getUserId({ headers: {} } as any), '2506')
      gw.getUserId = () => 'c:2506'
      assert.equal(io.getUserId({ headers: {} } as any), '2506')
      gw.getUserId = () => 'c:9999'
      assert.equal(io.getUserId({ headers: {} } as any), 'c:9999')
    } finally {
      io.stop()
      io.inbox.close()
    }
  })

  it('P0-1b: broadcasts sys.assistant_inflight to matching OPEN sockets and throttles milestone pushes per user', async () => {
    // 1. Direct socket fan-out with multi-tenant isolation & container default socket mapping
    const sent: Array<{ id: string; frame: SysAssistantInflight }> = []
    const sockets = [
      { id: 'u2506-bare', userId: '2506', readyState: 1, send: (d: string) => sent.push({ id: 'u2506-bare', frame: JSON.parse(d) }) },
      { id: 'u2506-comm', userId: 'c:2506', readyState: 1, send: (d: string) => sent.push({ id: 'u2506-comm', frame: JSON.parse(d) }) },
      { id: 'u2506-throw', userId: '2506', readyState: 1, send: () => { throw new Error('socket closed mid-write') } },
      { id: 'u2506-closed', userId: '2506', readyState: 3, send: (d: string) => sent.push({ id: 'u2506-closed', frame: JSON.parse(d) }) },
      { id: 'u2507-other', userId: 'c:2507', readyState: 1, send: (d: string) => sent.push({ id: 'u2507-other', frame: JSON.parse(d) }) },
      { id: 'bridge-default', userId: 'default', readyState: 1, send: (d: string) => sent.push({ id: 'bridge-default', frame: JSON.parse(d) }) },
    ]
    const frame: SysAssistantInflight = { type: 'sys.assistant_inflight', reason: 'worker_started', jobId: 'j-1', updatedAt: 12345 }

    // Without containerUid, 'default' socket is isolated from '2506'
    const deliveredMultiTenant = broadcastAssistantInflightToWsClients(sockets, s => s.userId, '2506', frame)
    assert.equal(deliveredMultiTenant, 2)
    assert.deepEqual(sent.map(x => x.id), ['u2506-bare', 'u2506-comm'])

    // With containerUid='2506', bridge 'default' socket also receives the push, while u2507 remains isolated
    sent.length = 0
    const deliveredContainer = broadcastAssistantInflightToWsClients(sockets, s => s.userId, '2506', frame, '2506')
    assert.equal(deliveredContainer, 3)
    assert.deepEqual(sent.map(x => x.id), ['u2506-bare', 'u2506-comm', 'bridge-default'])

    // 2. Per-user milestone throttle (coalescing burst into leading + 1 trailing) vs immediate lifecycle pushes
    const emitted: Array<{ userId: string; frame: SysAssistantInflight }> = []
    let fakeNow = 10_000
    const emitter = createInflightPushEmitter({
      broadcast: (userId, f) => emitted.push({ userId, frame: f }),
      milestoneThrottleMs: 40,
      now: () => fakeNow,
    })
    try {
      emitter.emit('2506', 'milestone', 'job-a')
      emitter.emit('2506', 'milestone', 'job-b')
      emitter.emit('2506', 'milestone', 'job-c')
      emitter.emit('9999', 'milestone', 'job-other') // distinct user fires immediately
      assert.equal(emitted.length, 2)
      assert.equal(emitted[0]?.frame.jobId, 'job-a')
      assert.equal(emitted[1]?.userId, '9999')

      fakeNow += 50
      await new Promise(resolve => setTimeout(resolve, 90))
      assert.equal(emitted.length, 3)
      assert.equal(emitted[2]?.userId, '2506')
      assert.equal(emitted[2]?.frame.reason, 'milestone')
      assert.equal(emitted[2]?.frame.jobId, 'job-c')

      // After throttle cooldown, next milestone fires leading immediately; queued trailing is cancelled by immediate push
      fakeNow += 100
      emitter.emit('2506', 'milestone', 'job-d') // leading (emitted[3])
      emitter.emit('2506', 'milestone', 'job-e') // queued trailing
      emitter.emit('2506', 'worker_terminal', 'job-e') // immediate cancels trailing (emitted[4])
      assert.equal(emitted.length, 5)
      assert.equal(emitted[3]?.frame.jobId, 'job-d')
      assert.equal(emitted[4]?.frame.reason, 'worker_terminal')
      await new Promise(resolve => setTimeout(resolve, 80))
      assert.equal(emitted.length, 5, 'pending milestone must be cancelled by immediate push')
    } finally {
      emitter.stop()
    }

    // 3. End-to-end runtime hooks: milestone listener, delivery callback, and onDelegateTerminal push frames
    const dir = mkdtempSync(join(tmpdir(), 'oc-assistant-push-rt-'))
    dirs.push(dir)
    const primaryKey = 'agent:main:webchat:dm:web-assistant-p2506'
    const rtPushes: Array<{ userId: string; frame: SysAssistantInflight }> = []
    const gw = {
      log: { warn() {} },
      sessions: { sessions: new Map(), getByKey: () => undefined },
      readBody: async () => '{}',
      sendJson() {},
      getUserId: () => '2506',
      _ensureDelegateInflightSurface: () => ({
        writeFailures: 0,
        listForSessionId: () => ({ items: [], nextCursor: null, truncated: false }),
        get: () => undefined,
      }),
      _ensureDelegateJobStore: () => ({ listNonTerminal: () => [], snapshotOf: () => undefined }),
    }
    const io = buildAssistantRoutesIo(gw as any, {
      uid: '2506',
      dbPath: join(dir, 'inbox.db'),
      router: Promise.resolve(new DecisionRouter({ enabled: false })),
      port: () => 18789,
      replay: async () => ({ kind: 'injected' as const }),
      sendLocal: async () => ({ kind: 'injected' as const }),
      broadcastInflightPush: (userId, f) => rtPushes.push({ userId, frame: f }),
      milestoneThrottleMs: 50,
    })
    try {
      io.inbox.upsertOperation({
        operationId: 'op-push-1',
        userId: '2506',
        requestHash: 'h1',
        jobId: 'dlg-push-1',
        agentId: 'coding-assistant',
        status: 'running',
      })
      recordAssistantWorkerMilestone('dlg-push-1', { phase: '分析内容中', liveHint: '正在阅读和分析现有资料' })
      assert.equal(rtPushes.some(p => p.userId === '2506' && p.frame.reason === 'milestone' && p.frame.jobId === 'dlg-push-1'), true)

      await io.delivery!.accept(
        {
          parentSessionKey: primaryKey,
          userId: 'c:2506',
          jobId: 'dlg-push-1',
          agentId: 'coding-assistant',
          goal: '修 bug',
          output: '修好了',
          once: true,
        },
        primaryKey,
        async () => ({ kind: 'injected' as const }),
      )
      assert.equal(rtPushes.some(p => p.userId === '2506' && p.frame.reason === 'callback' && p.frame.jobId === 'dlg-push-1'), true)

      io.onDelegateTerminal({
        id: 'dlg-push-1',
        agentId: 'coding-assistant',
        state: 'completed',
        parentSessionKey: primaryKey,
        callbackOriginUserId: 'c:2506',
      } as any)
      assert.equal(rtPushes.some(p => p.userId === '2506' && p.frame.reason === 'worker_terminal' && p.frame.jobId === 'dlg-push-1'), true)
    } finally {
      clearAssistantWorkerMilestone('dlg-push-1')
      io.stop()
      io.inbox.close()
    }
  })

  it('P0-2: runtime inspectWorker enforces tenant/terminal boundaries and tryNativeSteer steers active Roundtable & Swarm', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-assistant-steer-rt-'))
    dirs.push(dir)
    const primaryId = 'web-assistant-p2506'
    const primaryKey = `agent:main:webchat:dm:${primaryId}`
    const rtChildKey = 'agent:research-assistant:delegate:dm:rt-child-1'
    const swarmChildKey = 'agent:coding-assistant:delegate:dm:swarm-child-1'
    const convId = '11111111-2222-4333-8444-555555555555'
    const swarmDir = join(dir, convId, '.system_generated', 'swarm')
    mkdirSync(swarmDir, { recursive: true })
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        members: {
          coordinator: { role: 'coordinator', state: 'working' },
        },
      }),
    )
    writeFileSync(join(swarmDir, 'board.jsonl'), '')

    const sessions = new Map<string, any>([
      [
        primaryKey,
        { sessionKey: primaryKey, userId: 'c:2506', peerId: primaryId, channel: 'webchat', agentId: 'main' },
      ],
      [
        swarmChildKey,
        {
          sessionKey: swarmChildKey,
          runner: { getActiveSwarmTarget: () => ({ brainDir: dir, conversationId: convId }) },
        },
      ],
    ])
    const jobs = new Map<string, any>([
      [
        'job-rt',
        { id: 'job-rt', agentId: 'research-assistant', state: 'running', parentSessionKey: primaryKey, sessionKey: rtChildKey, callbackOriginUserId: 'c:2506' },
      ],
      [
        'job-swarm',
        { id: 'job-swarm', agentId: 'coding-assistant', state: 'running', parentSessionKey: primaryKey, sessionKey: swarmChildKey, callbackOriginUserId: 'c:2506' },
      ],
      [
        'job-done',
        { id: 'job-done', agentId: 'coding-assistant', state: 'completed', parentSessionKey: primaryKey, callbackOriginUserId: 'c:2506' },
      ],
      [
        'job-other-user',
        { id: 'job-other-user', agentId: 'coding-assistant', state: 'running', parentSessionKey: primaryKey, callbackOriginUserId: 'c:9999' },
      ],
    ])
    const gw = {
      log: { warn() {} },
      sessions: { sessions, getByKey: (k: string) => sessions.get(k) },
      readBody: async () => '{}',
      sendJson() {},
      getUserId: () => '2506',
      _ensureDelegateInflightSurface: () => ({
        writeFailures: 0,
        listForSessionId: () => ({ items: [], nextCursor: null, truncated: false }),
        get: () => undefined,
      }),
      _ensureDelegateJobStore: () => ({
        listNonTerminal: () => [...jobs.values()],
        snapshotOf: (id: string) => jobs.get(id),
      }),
    }
    const io = buildAssistantRoutesIo(gw as any, {
      uid: '2506',
      dbPath: join(dir, 'inbox.db'),
      router: Promise.resolve(new DecisionRouter({ enabled: false })),
      port: () => 18789,
      replay: async () => ({ kind: 'injected' as const }),
      sendLocal: async () => ({ kind: 'injected' as const }),
    })

    const steeredRt: Array<{ target: string; message: string }> = []
    const rtManager = new RoundtableManager()
    rtManager.register({
      sessionKey: rtChildKey,
      sessionId: 'rt-child-1',
      getStage: () => 'discussing',
      steer: (input: { target: string; message: string }) => {
        steeredRt.push(input)
        return { ok: true }
      },
    } as any)
    setDefaultRoundtableManager(rtManager)

    try {
      // Cross-tenant job returns null (404)
      assert.equal(await io.inspectWorker!('2506', 'job-other-user'), null)
      // Terminal job reports terminal=true
      const doneSnap = await io.inspectWorker!('2506', 'job-done')
      assert.equal(doneSnap?.terminal, true)

      // Roundtable native steer
      const rtSnap = await io.inspectWorker!('2506', 'job-rt')
      assert.ok(rtSnap && !rtSnap.terminal)
      const rtNative = await io.tryNativeSteer!('2506', rtSnap, '请额外评估合规风险')
      assert.equal(rtNative?.ok, true)
      assert.deepEqual(steeredRt, [{ target: 'all', message: '请额外评估合规风险' }])

      // Swarm native steer writes @coordinator directive to board.jsonl
      const swarmSnap = await io.inspectWorker!('2506', 'job-swarm')
      assert.ok(swarmSnap && !swarmSnap.terminal)
      const swarmNative = await io.tryNativeSteer!('2506', swarmSnap, '优先修复类型检查')
      assert.equal(swarmNative?.ok, true)
      const boardText = readFileSync(join(swarmDir, 'board.jsonl'), 'utf8')
      assert.match(boardText, /@coordinator/)
      assert.match(boardText, /优先修复类型检查/)
    } finally {
      setDefaultRoundtableManager(null)
      io.stop()
      io.inbox.close()
    }
  })
})
