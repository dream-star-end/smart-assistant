import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import type { AgentSession } from '../sessionTypes.js'

Object.assign(process.env, {
  OC_USER_ID: '307', OC_PROJECT_CONTEXT: '1', OC_SELFHOST_ENGINE_LOCAL_TURNS: '1',
  OPENCLAUDE_V3_MASTER_BASE_URL: 'https://master.invalid', OPENCLAUDE_V3_CONTAINER_TOKEN: 'fixture',
})
const { getSessionsDb, closeSessionsDb, watchSkillLearning, skillLearningSettings, buildAgentSkillStore } =
  await import('@openclaude/storage')
const { closeTaskboardDb, createProject, getTaskboardDb } = await import('../taskboard/db/index.js')
const { contextAuthorities } = await import('../contextAuthority.js')
const { maintenanceGrant } = await import('../turnMethodGrant.js')
const { setSkillMaintenanceGrant, finishSkillMaintenance, withSkillMaintenance } =
  await import('../contracts/skillMaintenance.js')
const { userSentTurnFrames } = await import('../contracts/routeWireFrames.js')
const { bindSkillWriteAttempt, bindSkillWriteIntent, lookupProjectMethod, proposeSkillMaintenance } =
  await import('../contracts/skillWriteIntent.js')
const db = getTaskboardDb()
after(closeTaskboardDb)
after(closeSessionsDb)
const projectId = createProject(db, { key: 'SKILL', name: 'project method' }).id
const origin = 'source-one'
const second = 'other-session'
const name = 'inventory-review'
const report = {
  description: '适用对象：库存表；触发：核对库存；排除：单笔支付',
  body: '按仓库分组，核验同版本明细和汇总。', verification: '两组库存小计均与原表相符',
}

test('a local methods rollback keeps clean personal learning without permitting project reads or recovery', () => {
  const prior = process.env.OC_CONTEXT_GOVERNANCE
  process.env.OC_CONTEXT_GOVERNANCE = 'memory53Methods=off'
  try {
    const grant = maintenanceGrant('test')
    assert.equal(grant.project, undefined)
    assert.equal(grant.allowRecovery, false)
    assert.equal(typeof grant.maintain, 'function')
  } finally {
    if (prior === undefined) Reflect.deleteProperty(process.env, 'OC_CONTEXT_GOVERNANCE')
    else process.env.OC_CONTEXT_GOVERNANCE = prior
  }
})

test('a signed project attempt can reuse its learned method in another DM only with live source and reader proofs', async t => {
  const original = globalThis.fetch
  const membership = new Map([[origin, projectId], [second, projectId]])
  let unavailable = false
  globalThis.fetch = async (_url, init) => {
    if (unavailable) return Response.json({}, { status: 503 })
    const { sessionIds } = JSON.parse(String(init?.body)) as { sessionIds: string[] }
    const scopes = Object.fromEntries(sessionIds.map(id => [id, { bound: true, boardProjectId: membership.get(id) }]))
    return Response.json({ ok: true, scopes })
  }
  t.after(() => { globalThis.fetch = original; setSkillMaintenanceGrant(undefined) })
  const store = await getSessionsDb()
  store.prepare(`INSERT INTO sessions_meta(id,agent_id,channel,peer_id,started_at,last_at)
    VALUES (?, 'main', 'webchat', ?, ?, ?)`).run(`agent:main:webchat:dm:${origin}`, origin, Date.now(), Date.now())
  const generation = await new Promise<string>(resolve => {
    const stop = watchSkillLearning((_enabled, gen) => { stop(); resolve(gen!) })
  })
  const grant = maintenanceGrant(generation)
  let notify!: (value: string) => void
  const result = new Promise<string>(resolve => { notify = resolve })
  grant.observe = stage => {
    if (['created', 'unavailable', 'scope-unverified', 'disabled', 'protected', 'revoked'].includes(stage)) notify(stage)
  }
  setSkillMaintenanceGrant(grant)
  function begin(peerId: string, allowed = true) {
    const sessionKey = `agent:main:webchat:dm:${peerId}`
    const fixture: Partial<AgentSession> = {
      channel: 'webchat', agentId: 'main', peerId, userId: '307', sessionKey, projectId,
      _externalTurnAbort: new AbortController(), _runningClientMessageId: 'one',
      _persistActiveTurn: async () => {}, _currentTurnKey: 'key', _currentTurnTraceId: 'trace',
    }
    const session = fixture as AgentSession
    const frame = {
      channel: 'webchat', type: 'inbound.message', peer: { kind: 'dm', id: peerId },
      idempotencyKey: `web:${peerId}:one`, content: { text: '核对库存汇总' }, clientMessageId: 'one',
    } as Parameters<typeof bindSkillWriteIntent>[1]
    userSentTurnFrames.add(frame)
    bindSkillWriteIntent(session, frame, 'one')
    session.turnChatProjectId = 'this-chat' // resolved at submit, not in the original frame
    const turn = contextAuthorities.beginTurn({
      sessionId: sessionKey, agentId: 'main', chatProjectId: session.turnChatProjectId,
      memoryPolicy: { allowed, reason: allowed ? 'on_demand_session' : 'explicit_ignore' },
      promptPrivacyFingerprint: 'fixture',
    })
    const caller = bindSkillWriteAttempt(session, undefined, () => true)!
    caller.callers.add('signed')
    t.after(() => turn.end())
    return { caller, session, turn }
  }
  const first = begin(origin)
  assert.match(String(withSkillMaintenance('核对库存', first.caller)), /仅本项目复用/)
  assert.equal(proposeSkillMaintenance(first.session, 'signed', name, report), true)
  finishSkillMaintenance(first.caller, first.session)
  first.turn.end()
  first.session._externalTurnAbort = undefined
  assert.equal(await result, 'created')
  const denied = begin(second, false)
  assert.equal(await lookupProjectMethod(denied.session, 'signed', 'view', name), undefined)
  denied.turn.end()
  const stale = begin(second)
  assert.equal(proposeSkillMaintenance(stale.session, 'signed', name, report), true)
  stale.turn.rotate()
  assert.equal(await lookupProjectMethod(stale.session, 'signed', 'view', name), undefined)
  let decision = ''
  grant.observe = stage => { decision = stage }
  finishSkillMaintenance(stale.caller, stale.session)
  assert.equal(decision, 'revoked')
  stale.turn.end()
  const next = begin(second)
  const view = () => lookupProjectMethod(next.session, 'signed', 'view', name)
  assert.equal(await lookupProjectMethod(next.session, 'signed', 'search', '核对库存'), undefined)
  assert.match(await lookupProjectMethod(next.session, 'signed', 'search', '核对库存表') ?? '', /inventory-review/)
  assert.equal(await lookupProjectMethod(next.session, 'signed', 'search', '核对库存表的单笔支付'), undefined)
  assert.match(await view() ?? '', /按仓库分组/)
  assert.equal(await buildAgentSkillStore('main').view(name), null)
  membership.set(origin, 'moved')
  assert.equal(await view(), undefined)
  membership.set(origin, projectId)
  unavailable = true
  assert.equal(await view(), undefined)
  unavailable = false
  assert.match(await view() ?? '', /按仓库分组/)
  await skillLearningSettings({ action: 'disable', revision: (await skillLearningSettings()).revision })
  assert.equal(await view(), undefined)
})
