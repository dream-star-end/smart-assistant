import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { DecisionRouter } from '../decisionRouter.js'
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

    io.delivery?.stop()
    io.inbox.close()
  })
})
