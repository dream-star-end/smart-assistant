import { assistantDelegation } from '../../delegateAssistantBridge.js'
import { snapshotPeekProjection } from './bootPeekProjection.js'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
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
  disableAssistantOrchestratorSession,
  enableAssistantOrchestratorSession,
} from '../orchestratorGuard.js'
import {
  assistantUserIdCandidates,
  buildAssistantRoutesIo,
  sameAssistantUserId,
} from '../runtime.js'

const { installAssistantBoardPort } = await import('../../taskboard/hostBindings.js')
installAssistantBoardPort()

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
      delegation: assistantDelegation, snapshotPeekProjection,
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
      delegation: assistantDelegation, snapshotPeekProjection,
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

  it('retries chat_apps_push once on unavailable receipt and never retries unknown/quiet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-assistant-push-retry-'))
    dirs.push(dir)
    const primaryKey = 'agent:main:webchat:dm:web-assistant-p2506'
    enableAssistantOrchestratorSession(primaryKey)
    const pushBodies: Array<Record<string, unknown>> = []
    const outcomes: Array<Record<string, unknown>> = [
      { ok: true, delivered: 0, outcome: 'unavailable' },
      { ok: true, delivered: 1, outcome: 'delivered' },
      { ok: true, delivered: 0, outcome: 'unknown' },
      { ok: true, delivered: 0, outcome: 'quiet' },
    ]
    const warns: string[] = []
    const gw: any = {
      log: {
        info() {},
        warn(msg: string) {
          warns.push(msg)
        },
        error() {},
      },
      sessions: { getByKey: () => undefined },
      getUserId: () => '2506',
      readBody: async () => '',
      sendJson() {},
      _ensureDelegateJobStore: () => ({
        snapshotOf: () => undefined,
        listSnapshots: () => [],
      }),
      _ensureDelegateInflightSurface: () => ({ list: () => [], get: () => undefined }),
      _delegateCancelHost: () => ({}),
    }
    const io = buildAssistantRoutesIo(gw, {
      uid: '2506',
      dbPath: join(dir, 'inbox.db'),
      router: Promise.resolve(new DecisionRouter({ route: async () => ({ tier: 'routine', reason: 'test' }) } as any)),
      port: () => 18789,
      delegation: assistantDelegation,
      snapshotPeekProjection,
      chatPushRetryDelayMs: 10,
      masterConfigProvider: () => ({
        baseUrl: 'http://127.0.0.1:18791',
        bearer: 'oc-v3.c1.secret',
      }),
      masterFetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'))
        if (body.action === 'chat_apps_push') {
          pushBodies.push(body)
          const next = outcomes.shift() ?? { ok: true, delivered: 0, outcome: 'failed' }
          return Response.json(next)
        }
        return Response.json({ ok: true })
      },
      replay: async () => ({ kind: 'injected' as const }),
      sendLocal: async () => ({ kind: 'injected' as const }),
    })
    try {
      io.inbox.updatePreferences('2506', { chatAppsSyncEnabled: true, quietHoursEnabled: false })
      const makeJob = (id: string, prompt: string) => ({
        id,
        agent: 'main',
        schedule: '0 23 * * *',
        label: '晚间提醒',
        prompt,
        sourceSessionKey: primaryKey,
        sourceUserId: '2506',
      })
      const reminderPrompt = '请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: 吃药'
      await io.wrapCronOriginInject(
        makeJob('j1', reminderPrompt) as any,
        { dueMinuteKey: 1, deliveryId: 'd1' } as any,
        async () => ({ kind: 'injected' }),
      )
      await new Promise(r => setTimeout(r, 60))
      assert.equal(pushBodies.length, 2)
      assert.equal(pushBodies[0]!.kind, 'reminder')
      assert.equal(pushBodies[1]!.kind, 'reminder')
      assert.equal(warns.length, 0)

      await io.wrapCronOriginInject(
        makeJob('j2', '整理日报') as any,
        { dueMinuteKey: 2, deliveryId: 'd2' } as any,
        async () => ({ kind: 'injected' }),
      )
      await new Promise(r => setTimeout(r, 60))
      assert.equal(pushBodies.length, 3)
      assert.equal(pushBodies[2]!.kind, 'callback')
      assert.equal(warns.length, 1)

      await io.wrapCronOriginInject(
        makeJob('j3', '整理周报') as any,
        { dueMinuteKey: 3, deliveryId: 'd3' } as any,
        async () => ({ kind: 'injected' }),
      )
      await new Promise(r => setTimeout(r, 60))
      assert.equal(pushBodies.length, 4)
      assert.equal(warns.length, 1)

      // 4. Turning chatAppsSyncEnabled off before retry fires cancels the retry
      outcomes.push({ ok: true, delivered: 0, outcome: 'unavailable' })
      await io.wrapCronOriginInject(
        makeJob('j4', reminderPrompt) as any,
        { dueMinuteKey: 4, deliveryId: 'd4' } as any,
        async () => ({ kind: 'injected' }),
      )
      io.inbox.updatePreferences('2506', { chatAppsSyncEnabled: false, quietHoursEnabled: false })
      await new Promise(r => setTimeout(r, 60))
      assert.equal(pushBodies.length, 5)
    } finally {
      disableAssistantOrchestratorSession(primaryKey)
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
      delegation: assistantDelegation, snapshotPeekProjection,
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
      delegation: assistantDelegation, snapshotPeekProjection,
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

  it('Phase 3B-1 & 3B-2: wrapCronOriginInject respects quietHours + chatApps sync, syncChatAppsPrefs posts to Master, and cold parent lazily hydrates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-assistant-3b-'))
    dirs.push(dir)
    const primaryId = 'web-assistant-cold-2506'
    const primaryKey = `agent:main:webchat:dm:${primaryId}`
    const normalKey = 'agent:main:webchat:dm:web-normal-2506'

    const masterCalls: Array<Record<string, unknown>> = []
    const wsFrames: SysAssistantInflight[] = []
    const sessions = new Map<string, any>()
    let getOrCreateCalls = 0

    // Local mock /api/agents/:id/delegate server to verify cold hydration end-to-end
    const delegateServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            jobId: 'dlgjob-hydrated-1',
            agentId: 'coding-assistant',
            sessionKey: 'agent:coding-assistant:delegate:dm:child-1',
            status: 'running',
          }),
        )
      })
    })
    await new Promise<void>(resolve => delegateServer.listen(0, '127.0.0.1', resolve))
    const addr = delegateServer.address()
    assert.ok(addr && typeof addr !== 'string')

    const nightUtcMs = Date.UTC(2026, 11, 13, 15, 30, 0) // 23:30 UTC+8
    const dayUtcMs = Date.UTC(2026, 11, 13, 2, 30, 0) // 10:30 UTC+8
    let currentNow = nightUtcMs

    const gw = {
      log: { warn() {} },
      deps: {
        agentsConfig: { agents: [{ id: 'main', name: 'Main' }] },
        config: { defaults: { model: 'antigravity-gemini-4-carbon' } },
      },
      sessions: {
        sessions,
        getByKey: (k: string) => sessions.get(k),
        getOrCreate: async (opts: any) => {
          getOrCreateCalls++
          const created = {
            sessionKey: opts.sessionKey,
            agentId: opts.agent.id,
            channel: opts.channel,
            peerId: opts.peerId,
            userId: opts.userId,
          }
          sessions.set(opts.sessionKey, created)
          return created
        },
      },
      readBody: async () => '{}',
      sendJson() {},
      getUserId: () => '2506',
      _getAgentsConfigUserView: async () => ({ agents: [{ id: 'main', name: 'Main' }] }),
      _ensureDelegateInflightSurface: () => ({
        writeFailures: 0,
        listForSessionId: () => ({ items: [], nextCursor: null, truncated: false }),
        get: () => undefined,
      }),
      _ensureDelegateJobStore: () => ({ listNonTerminal: () => [], snapshotOf: () => undefined }),
    }

    const io = buildAssistantRoutesIo(gw as any, {
      delegation: assistantDelegation, snapshotPeekProjection,
      uid: '2506',
      dbPath: join(dir, 'inbox.db'),
      router: Promise.resolve(new DecisionRouter({ enabled: false })),
      port: () => addr.port,
      now: () => currentNow,
      broadcastInflightPush: (_uid, frame) => wsFrames.push(frame),
      masterConfigProvider: () => ({
        baseUrl: 'http://127.0.0.1:18791',
        bearer: 'oc-v3.c2506.secret',
      }),
      masterFetchImpl: async (_url, init) => {
        masterCalls.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>)
        return Response.json({ ok: true })
      },
      replay: async () => ({ kind: 'injected' as const }),
      sendLocal: async () => ({ kind: 'injected' as const }),
    })

    enableAssistantOrchestratorSession(primaryKey)
    try {
      // 1. Enable quietHours + chatAppsSyncEnabled and verify sync_prefs hits Master
      io.inbox.updatePreferences('2506', {
        quietHoursEnabled: true,
        quietHoursStart: '22:00',
        quietHoursEnd: '08:00',
        timezoneOffsetMinutes: 480,
        chatAppsSyncEnabled: true,
      })
      io.syncChatAppsPrefs?.('2506', true)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(masterCalls.length, 1)
      assert.deepEqual(masterCalls[0], { action: 'sync_prefs', chatAppsSyncEnabled: true })

      // 2. Cron origin-session during quiet hours -> silenced into quiet_pill + WS callback push, NO deliver() and NO chat_apps_push
      let delivered = 0
      const quietRes = await io.wrapCronOriginInject(
        {
          id: 'remind-daily-brief',
          schedule: '0 9 * * *',
          agent: 'main',
          label: '每日简报',
          prompt: '请直接输出以下提醒内容,不要添加任何额外文字:\n\n⏰ 提醒: 检查今日待办',
          sourceSessionKey: primaryKey,
          sourceUserId: 'c:2506',
        },
        { dueMinuteKey: 29912345, deliveryId: 'cron.abc' },
        async () => {
          delivered++
          return { kind: 'injected' }
        },
      )
      assert.deepEqual(quietRes, { kind: 'injected' })
      assert.equal(delivered, 0, 'quiet hours must NOT wake the main conversation')
      const storedQuiet = io.inbox
        .listRecentItems('2506')
        .find(i => i.jobId === 'cron-remind-daily-brief-29912345')
      assert.ok(storedQuiet)
      assert.equal(storedQuiet.notifyPolicy, 'quiet_pill')
      assert.equal(storedQuiet.payload.goal, '每日简报')
      assert.equal(storedQuiet.payload.output, '检查今日待办')
      assert.equal(
        wsFrames.some(f => f.reason === 'callback' && f.jobId === 'cron-remind-daily-brief-29912345'),
        true,
      )
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(masterCalls.length, 1, 'quiet hours cron must NOT push to chatApps')

      // 3. Outside quiet hours with chatAppsSyncEnabled=true -> delivers normally + fires chat_apps_push
      currentNow = dayUtcMs
      const dayRes = await io.wrapCronOriginInject(
        {
          id: 'remind-daily-brief',
          schedule: '0 9 * * *',
          agent: 'main',
          label: '每日简报',
          prompt: '整理今日热点简报',
          sourceSessionKey: primaryKey,
          sourceUserId: '2506',
        },
        { dueMinuteKey: 29912999, deliveryId: 'cron.def' },
        async () => {
          delivered++
          return { kind: 'injected' }
        },
      )
      assert.deepEqual(dayRes, { kind: 'injected' })
      assert.equal(delivered, 1)
      await new Promise(resolve => setTimeout(resolve, 20))
      assert.equal(masterCalls.length, 2)
      assert.equal(masterCalls[1].action, 'chat_apps_push')
      assert.equal(masterCalls[1].outboundId, 'cron-remind-daily-brief-29912999')
      assert.equal(masterCalls[1].kind, 'callback')
      assert.match(String(masterCalls[1].text), /每日简报/)

      // 4. Non-assistant session passes straight through even during quiet hours
      currentNow = nightUtcMs
      const normalRes = await io.wrapCronOriginInject(
        {
          id: 'remind-normal-1',
          schedule: '0 9 * * *',
          agent: 'main',
          prompt: '普通会话提醒',
          sourceSessionKey: normalKey,
          sourceUserId: '2506',
        },
        { dueMinuteKey: 29913000, deliveryId: 'cron.ghi' },
        async () => {
          delivered++
          return { kind: 'injected' }
        },
      )
      assert.deepEqual(normalRes, { kind: 'injected' })
      assert.equal(delivered, 2)

      // 5. Cold container parent lazy hydration on delegate() for orchestrator session
      assert.equal(sessions.has(primaryKey), false)
      const receipt = await io.delegate({ headers: {} } as any, {
        async: true,
        goal: '手机端确认后执行任务',
        parentSessionKey: primaryKey,
        targetAgentId: 'coding-assistant',
        effort: 'medium',
        execMode: 'single_worker',
        callbackOnComplete: 'origin-inject',
        idempotencyKey: 'op-cold-1',
      })
      assert.equal(getOrCreateCalls, 1)
      assert.equal(sessions.has(primaryKey), true)
      assert.equal(receipt.jobId, 'dlgjob-hydrated-1')

      // 6. Cold non-orchestrator session STILL fails closed with 409 PARENT_NOT_LIVE
      await assert.rejects(
        () =>
          io.delegate({ headers: {} } as any, {
            async: true,
            goal: '普通会话冷态委派',
            parentSessionKey: normalKey,
            targetAgentId: 'coding-assistant',
            effort: 'medium',
            execMode: 'single_worker',
            callbackOnComplete: 'origin-inject',
            idempotencyKey: 'op-cold-normal',
          }),
        (err: any) => err?.status === 409 && err?.code === 'PARENT_NOT_LIVE',
      )
      assert.equal(getOrCreateCalls, 1, 'non-orchestrator session must NOT be lazily hydrated')
    } finally {
      disableAssistantOrchestratorSession(primaryKey)
      delegateServer.close()
      io.stop()
      io.inbox.close()
    }
  })

  it('OCV5-1301: surfaces, inspects, and cancels single-user container jobs stamped with default userId while blocking foreign users', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-assistant-default-uid-'))
    dirs.push(dir)
    const primarySid = 'web-assistant-default-uid-1'
    const primaryKey = `agent:main:webchat:dm:${primarySid}`
    const runningJob = {
      id: 'dlgjob-default-live-1',
      agentId: 'office-assistant',
      state: 'running',
      parentSessionKey: primaryKey,
      sessionKey: 'agent:office-assistant:delegate:main:1:abc',
      callbackOriginUserId: 'default',
      createdAt: 1000,
      lastActivityAt: 1500,
    }
    const surfaceRow = {
      jobId: runningJob.id,
      parentSessionKey: primaryKey,
      agentId: 'office-assistant',
      state: 'running',
      goal: '写一份对比报告',
      liveHint: '正在写入 Markdown',
      userId: 'default',
      createdAt: 1000,
      updatedAt: 1500,
    }
    const cancelledIds: string[] = []
    const gw = {
      log: { warn() {} },
      wsClients: new Map(),
      sessions: {
        sessions: new Map(),
        getByKey(key: string) {
          return key === primaryKey ? { key: primaryKey, agentId: 'main' } : undefined
        },
        getById(id: string) {
          return id === primarySid ? { key: primaryKey, agentId: 'main' } : undefined
        },
      },
      _ensureDelegateInflightSurface: () => ({
        writeFailures: 0,
        listForSessionId(sid: string, opts: { userId?: string }) {
          if (sid === primarySid && opts.userId === 'default') {
            return { items: [surfaceRow], truncated: false }
          }
          return { items: [], truncated: false }
        },
        get(jobId: string) {
          return jobId === runningJob.id ? surfaceRow : undefined
        },
      }),
      _ensureDelegateJobStore: () => ({
        listNonTerminal: () => [runningJob],
        snapshotOf: (id: string) => (id === runningJob.id ? runningJob : undefined),
        onTerminal: () => () => {},
      }),
      _delegateCancelHost: () => ({
        delegateJobs: () => ({
          snapshotOf: (id: string) => (id === runningJob.id ? runningJob : undefined),
          fail: (id: string) => {
            cancelledIds.push(id)
            runningJob.state = 'failed'
            return runningJob
          },
        }),
        delegateInflightSurface: () => ({
          get: (id: string) => (id === runningJob.id ? surfaceRow : undefined),
          markTerminal: () => {},
        }),
        abortDelegateRun: () => true,
        sessions: { sessions: new Map(), getByKey: () => undefined },
        log: { info() {}, warn() {} },
      }),
    } as any

    const io = buildAssistantRoutesIo(gw, {
      delegation: assistantDelegation, snapshotPeekProjection,
      uid: '2506',
      dbPath: join(dir, 'inbox.db'),
      router: Promise.resolve({ route: async () => ({}) } as any),
      port: () => 0,
      replay: async () => ({ delivered: true, mode: 'injected' } as any),
      sendLocal: async () => ({ kind: 'injected' } as any),
    })

    try {
      io.inbox.setPrimarySession({
        userId: '2506',
        sessionId: primarySid,
        agentId: 'main',
        title: '个人助理',
      })
      io.inbox.setMode('2506', primaryKey, true)

      // Container owner ("2506" and commercial alias "c:2506") sees live "default"-stamped job
      const snapBare = await io.workers('2506')
      assert.equal(snapBare.items.length, 1)
      assert.equal(snapBare.items[0].jobId, runningJob.id)
      assert.equal(snapBare.items[0].state, 'running')
      assert.equal(snapBare.items[0].title, '写一份对比报告')

      const snapComm = await io.workers('c:2506')
      assert.equal(snapComm.items.length, 1)
      assert.equal(snapComm.items[0].jobId, runningJob.id)

      // Owner can inspectWorker (required for Steer)
      const inspected = await io.inspectWorker?.('2506', runningJob.id)
      assert.ok(inspected)
      assert.equal(inspected?.jobId, runningJob.id)
      assert.equal(inspected?.terminal, false)

      // Foreign user MUST NOT see, inspect, or cancel the container owner's "default" job
      const snapForeign = await io.workers('c:9999')
      assert.equal(snapForeign.items.length, 0)
      assert.equal(await io.inspectWorker?.('c:9999', runningJob.id), null)
      await assert.rejects(
        () => io.cancel('c:9999', runningJob.id),
        (err: any) => err?.status === 404 && err?.code === 'JOB_NOT_FOUND',
      )

      // Container owner CAN cancel the "default"-stamped live job
      const cancelRes = (await io.cancel('2506', runningJob.id)) as { ok?: boolean; jobId?: string }
      assert.equal(cancelRes.ok, true)
      assert.equal(cancelRes.jobId, runningJob.id)
      assert.ok(cancelledIds.includes(runningJob.id))

      // Container owner CAN allowWorkspaceRootArtifacts while foreign user CANNOT
      assert.equal(io.allowWorkspaceRootArtifacts?.('2506'), true)
      assert.equal(io.allowWorkspaceRootArtifacts?.('c:2506'), true)
      assert.equal(io.allowWorkspaceRootArtifacts?.('c:9999'), false)

      // Multi-tenant (no containerUid) MUST NOT equate "default" with any numeric user
      assert.equal(sameAssistantUserId('default', '2506'), false)
      assert.equal(sameAssistantUserId('default', 'c:2506'), false)
      assert.deepEqual(assistantUserIdCandidates('2506'), ['2506', 'c:2506'])
      // Even with containerUid='2506', foreign user 'c:9999' NEVER gets 'default' or matches '2506'
      assert.equal(sameAssistantUserId('default', 'c:9999', '2506'), false)
      assert.equal(sameAssistantUserId('c:9999', '2506', '2506'), false)
      assert.deepEqual(assistantUserIdCandidates('c:9999', '2506'), ['c:9999', '9999'])
    } finally {
      disableAssistantOrchestratorSession(primaryKey)
      io.stop()
      io.inbox.close()
    }
  })

  it('cluster node dispatch uses callbackOnComplete=none and cascades edges without injecting non-hub callbacks into main chat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cluster-cb-isolation-'))
    dirs.push(dir)
    const primarySid = 'web-assistant-cluster-iso-1'
    const primaryKey = `agent:main:webchat:dm:${primarySid}`
    const postedPayloads: Array<{ path: string; body: Record<string, unknown> }> = []
    let nextJobSeq = 0
    const delegateServer = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        postedPayloads.push({ path: req.url ?? '', body })
        nextJobSeq += 1
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          status: 'running',
          jobId: `dlgjob-cluster-iso-${nextJobSeq}`,
          agentId: (req.url ?? '').split('/').filter(Boolean)[2] ?? 'research-assistant',
          sessionKey: `agent:research-assistant:delegate:main:${nextJobSeq}`,
        }))
      })
    })
    await new Promise<void>((resolve) => delegateServer.listen(0, '127.0.0.1', resolve))
    const addr = delegateServer.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    const sessions = new Map<string, any>([
      [primaryKey, { sessionKey: primaryKey, userId: '2506', agentId: 'main', peerId: primarySid }],
    ])
    const gw = {
      log: { info() {}, warn() {}, error() {}, debug() {} },
      sessions: {
        getByKey: (key: string) => sessions.get(key),
      },
      _ensureDelegateJobStore: () => ({ listNonTerminal: () => [], snapshotOf: () => undefined }),
      _ensureDelegateInflightSurface: () => ({ get: () => undefined }),
      _delegateCancelHost: () => ({}),
    } as any
    const io = buildAssistantRoutesIo(gw, {
      dbPath: join(dir, 'assistant-inbox.db'),
      delegation: assistantDelegation,
      snapshotPeekProjection: () => ({ list: [], messages: [] }) as any,
      router: Promise.resolve(new DecisionRouter({ enabled: false })),
      uid: '2506',
      port: () => port,
      replay: async () => ({ kind: 'injected' }),
      sendLocal: async () => ({ kind: 'injected' }),
      broadcastInflightPush: () => {},
    })
    try {
      io.inbox.setPrimarySession({ userId: '2506', sessionId: primarySid, agentId: 'main', title: '个人助理' })
      io.inbox.setMode('2506', primaryKey, true)
      enableAssistantOrchestratorSession(primaryKey)

      const { node: radar } = io.inbox.cluster.createNode('2506', {
        name: '前沿雷达', role: '情报巡检', targetAgentId: 'research-assistant', modelTier: 'fast',
      })
      const { node: analyst } = io.inbox.cluster.createNode('2506', {
        name: '研判员', role: '深度分析', targetAgentId: 'research-assistant', modelTier: 'balanced',
      })
      io.inbox.cluster.createEdge('2506', {
        fromNodeId: radar.id, toNodeId: analyst.id, label: '高价值信号', trigger: 'non_silent',
      })

      const wake = await io.cluster!.handleHttp('clusterWakeNode', '2506', radar.id, { reason: 'manual_wake' }) as { ok: boolean; jobId?: string }
      assert.equal(wake.ok, true)
      assert.equal(postedPayloads.length, 1)
      assert.equal(postedPayloads[0]?.body.callbackOnComplete, 'none')

      io.onDelegateTerminal({
        id: wake.jobId!,
        agentId: 'research-assistant',
        state: 'completed',
        kind: 'delegate',
        callback: 'none',
        callbackState: 'skipped_silent',
        callbackEpoch: 0,
        fencingEpoch: 1,
        attemptNo: 1,
        generation: 0,
        checkpointKind: 'none',
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
        expiresAt: null,
        notifyRetryAt: null,
        notifyAttempt: 0,
        notifyClaimedUntil: null,
        terminalCommittedAt: Date.now(),
        result: { httpStatus: 200, body: { ok: true, output: '发现高价值竞品动态' } },
      })

      for (let i = 0; i < 40 && postedPayloads.length < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      // Downstream node cascaded automatically with callbackOnComplete='none'
      assert.equal(postedPayloads.length, 2)
      assert.equal(postedPayloads[1]?.body.callbackOnComplete, 'none')
      // Radar node returned to sleep with lastSummary persisted, and zero main-chat callback enqueued
      const radarAfter = io.inbox.cluster.getNode('2506', radar.id)
      assert.equal(radarAfter?.status, 'sleep')
      assert.equal(radarAfter?.activeJobId, null)
      assert.match(String(radarAfter?.lastSummary ?? ''), /发现高价值竞品动态/)
      assert.equal(io.inbox.listRecentItems('2506').length, 0)
      assert.equal(io.inbox.countUnread('2506'), 0)
    } finally {
      disableAssistantOrchestratorSession(primaryKey)
      delegateServer.close()
      io.stop()
      io.inbox.close()
    }
  })
})
