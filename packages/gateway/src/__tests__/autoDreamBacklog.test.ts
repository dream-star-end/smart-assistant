import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test, type TestContext } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import {
  getSessionsDb, indexTurn, loadAutoDreamQueue, MemoryDir, paths, ProjectMemoryLedger,
  recordAutoDreamSuccessfulSession, settleAutoDreamQueue,
} from '@openclaude/storage'
import { AutoDreamService } from '../autoDream.js'
import { parseAutoDreamPolicy } from '../autoDreamPolicy.js'
import { GatewayRuntimeState } from '../gatewayRuntimeState.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
import { installAssistantBoardPort } from '../taskboard/hostBindings.js'
import { createProject, openTaskboardDb } from '../taskboard/db/index.js'

GatewayRuntimeState.installFeaturePorts()
installAssistantBoardPort()
installMemoryControlsPort()
const day = 86_400_000
const userId = 'default'
const policy = {
  enabled: true, mode: 'legacy_memory_v1', modelId: 'test', modelName: 'test',
  minNewSessions: 5, minIntervalHours: 24, projectAgeFallback: true,
}
const fixture = (t: TestContext, agentId: string) => {
  const env = {
    OC_USER_ID: '509', OC_PROJECT_CONTEXT: '1', OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.invalid',
    OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
  }
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const)
  Object.assign(process.env, env)
  const db = openTaskboardDb(paths.taskboardDb)
  const { id: board } = createProject(db, { key: agentId.toUpperCase(), name: '看板' })
  const old = globalThis.fetch
  const scopes = new Map<string, string | null>()
  const unsupported = new Set<string>()
  let n = 0
  const work = { now: Date.now(), online: true, enabled: true, fallback: true, prompts: [] as string[], reads: 0 }
  globalThis.fetch = async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).action, 'dream_scope')
    work.reads++
    if (!work.online) return Response.json({}, { status: 503 })
    return Response.json({ ok: true, unsupported: [...unsupported], scopes: Object.fromEntries([...scopes].map(([peerId, id]) => [
      peerId, { bound: !!id, boardProjectId: id },
    ])) })
  }
  t.after(() => {
    db.close()
    globalThis.fetch = old
    for (const [k, v] of saved) {
      if (v === undefined) Reflect.deleteProperty(process.env, k)
      else process.env[k] = v
    }
  })
  const record = async (opts: {
    projectId?: string | null; missing?: boolean; age?: number; owner?: string; held?: boolean; mismatch?: boolean
  } = {}) => {
    const peerId = `web${agentId}queue${++n}`
    const sessionKey = `agent:${agentId}:webchat:dm:${peerId}`
    const projectId = opts.projectId === undefined ? board : opts.projectId
    scopes.set(peerId, projectId)
    const userText = `项目约定${n}：以后每次都列出可复核报价。`
    if (!opts.missing) await indexTurn(sessionKey, 1, userText, '收到')
    const markerSeq = await recordAutoDreamSuccessfulSession({
      agentId, sessionId: sessionKey, channel: 'webchat', completedAt: work.now - (opts.age ?? day),
      source: {
        userId: opts.owner ?? userId, projectId, turnIdx: 1, peerId, awaitPolicy: opts.held,
        userHash: sha256Hex(opts.mismatch ? 'another source' : userText),
      },
    })
    return {
      peerId, markerSeq, sessionKey, agentId, channel: 'webchat', userId,
      userText, assistantText: '收到', projectId: projectId ?? undefined,
    }
  }
  const create = (beforeReturn?: () => void) => new AutoDreamService({
    now: () => work.now,
    policyClient: { get: async () => parseAutoDreamPolicy({
      ...policy, enabled: work.enabled, projectAgeFallback: work.fallback,
    }) } as never,
    runModel: async ({prompt}) => {
      work.prompts.push(prompt)
      beforeReturn?.()
      return JSON.stringify({
        upserts: [{ file: 'quote.md', name: '项目报价', description: '列出报价', type: 'project', body: '列出可复核报价。' }],
        deletes: [], summary: 'ok',
      })
    },
  })
  const wake = (service: AutoDreamService, live = () => true) => service.wakeDueProjects(async () => [agentId], live)
  const queue = () => loadAutoDreamQueue({agentId, userId, projectId: board, afterSeq: 0, limit: 20})
  return { agentId, board, work, scopes, unsupported, create, record, wake, queue, ledger: new ProjectMemoryLedger(db) }
}

test('verified status excludes unsupported, rebound and unpaired sources; idle tick never counts or learns them', async t => {
  const { agentId, board, record, work, create, wake, scopes, unsupported, queue } = fixture(t, 'stats')
  const valid = await record()
  const missing = await record()
  scopes.delete(missing.peerId)
  const rebound = await record()
  scopes.set(rebound.peerId, null)
  const projected = await record({projectId: null})
  scopes.set(projected.peerId, board)
  await record({missing: true})
  const held = await record({held: true})
  await record({owner: 'other'})
  const chat = await record({projectId: null})
  scopes.delete(chat.peerId)
  unsupported.add(chat.peerId)
  await recordAutoDreamSuccessfulSession({ agentId, sessionId: 'orphan', channel: 'webchat', completedAt: 1 })
  await settleAutoDreamQueue({
    agentId, userId, projectId: board, afterSeq: 0, learningEpoch: 'b'.repeat(32),
    reviewed: [], decision: { seq: held.markerSeq, allowed: true },
  })
  const service = create()
  const initial = await service.getPublicStatus(agentId)
  assert.equal(initial.pendingSessions, 1)
  assert.equal(initial.excludedSources, 4)
  assert.deepEqual(initial.sourceBreakdown, {
    unknownOwnerOrDeleted: 1, unsupported: 1, scopeMismatch: 2, legacyWithoutSource: 1,
  })
  assert.equal(initial.unpairedSources, 1)
  assert.doesNotMatch(JSON.stringify(initial), /webstatsqueue|项目约定/)
  work.online = false
  const outage = await service.getPublicStatus(agentId)
  assert.equal(outage.pendingVerification, true)
  assert.equal(outage.sourceBreakdown, undefined)
  await wake(service)
  assert.equal(work.prompts.length, 0)
  assert.equal((await queue()).sources.length, 4)
  work.online = true
  await wake(create())
  assert.equal(work.prompts.length, 1)
  assert.ok(work.prompts[0]!.includes(valid.userText))
  assert.doesNotMatch(work.prompts[0]!, /项目约定[2-7]/)
  assert.equal((await queue()).sources.length, 3)
})

test('one signed older project wakes without a new message, keeps legacy orphans, and cannot charge twice', async t => {
  const { agentId, board, record, work, create, wake, queue, ledger } = fixture(t, 'aging')
  const orphan = await recordAutoDreamSuccessfulSession({ agentId, sessionId: 'orphan', channel: 'webchat', completedAt: 1 })
  const valid = await record({ age: day - 1 })
  const service = create()
  await wake(service)
  assert.equal(work.prompts.length, 0)
  work.now += 1
  work.fallback = false
  await wake(create())
  work.fallback = true
  work.enabled = false
  await wake(create())
  work.enabled = true
  await wake(create(), () => false)
  assert.equal(work.prompts.length, 0)
  await Promise.all([wake(create()), wake(create())])
  assert.equal(work.prompts.length, 1)
  assert.deepEqual(ledger.listOfficial(board).map(x => x.slug), ['quote.md'])
  assert.equal((await new MemoryDir(agentId).list()).length, 0)
  const state = JSON.parse(await readFile(paths.agentAutoDreamState(agentId), 'utf8'))
  assert.ok(state.sessionsProcessedThroughSeq > orphan)
  assert.equal(state.sessionsProcessedThroughSeq, valid.markerSeq)
  assert.equal(state.lastProjectWakeAt, work.now)
  assert.equal((await queue()).unknownSources, 1)
  assert.equal((await queue()).sources.length, 0)
  await record()
  work.now += day / 2
  await wake(create())
  assert.equal(work.prompts.length, 1)
})

test('a rebound while the model runs cannot land a project write or acknowledge the original marker', async t => {
  const { board, record, work, create, wake, queue, scopes, ledger } = fixture(t, 'fence')
  const row = await record()
  await wake(create(() => scopes.set(row.peerId, null)))
  assert.equal(work.prompts.length, 1)
  assert.equal(ledger.listOfficial(board).length, 0)
  assert.equal((await queue()).sources.length, 1)
  work.now += day / 2
  scopes.set(row.peerId, board)
  await wake(create())
  assert.equal(work.prompts.length, 1)
})

test('the ordinary five-session threshold requires five usable sessions; only a selected old source can bypass it', async t => {
  const { board, record, work, create, wake, scopes } = fixture(t, 'scope')
  for (let i = 0; i < 4; i++) {
    const row = await record({projectId: null})
    scopes.set(row.peerId, board)
  }
  await create().maybeSchedule(await record({projectId: null}))
  await record({mismatch: true})
  await record({age: 1})
  await wake(create())
  assert.equal(work.prompts.length, 0)
})

test('a bounded settings preview leaves old pairs unverified, not lost or disallowed for the live worker', async t => {
  const { agentId, create, work, wake, record } = fixture(t, 'preview')
  const target = await record()
  const db = await getSessionsDb()
  db.prepare(`INSERT INTO sessions_fts(session_id, turn_idx, role, content, content_fts)
    WITH RECURSIVE turns(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM turns WHERE n < 2050)
    SELECT 'unrelated', n, 'user', 'not in preview', '' FROM turns`).run()
  const service = create()
  const partial = await service.getPublicStatus(agentId)
  assert.equal(partial.pendingVerification, true)
  assert.equal(partial.unpairedSources, undefined)
  await wake(service)
  assert.equal(work.prompts.length, 1)
  assert.ok(work.prompts[0]!.includes(target.userText))
  assert.doesNotMatch(work.prompts[0]!, /not in preview/)
})

test('local rollback cannot enable an idle wake even with master consent', () => {
  const prior = process.env.OC_CONTEXT_GOVERNANCE
  process.env.OC_CONTEXT_GOVERNANCE = 'memory53Wake=off'
  try {
    const effective = parseAutoDreamPolicy(policy)
    assert.ok(effective.enabled)
    assert.equal(effective.projectAgeFallback, undefined)
  } finally {
    if (prior === undefined) Reflect.deleteProperty(process.env, 'OC_CONTEXT_GOVERNANCE')
    else process.env.OC_CONTEXT_GOVERNANCE = prior
  }
})

test('a disabled master capability or optimizer mode cannot authorize the sparse-project path', () => {
  for (const input of [
    { ...policy, projectAgeFallback: 'true' },
    { ...policy, projectAgeFallback: undefined },
    { ...policy, mode: 'optimizer_v2', auditContext: { preferences: {}, installedPlugins: [] } },
  ]) {
    const projection = parseAutoDreamPolicy(input)
    assert.ok(projection.enabled)
    assert.equal(projection.projectAgeFallback, undefined)
  }
})
