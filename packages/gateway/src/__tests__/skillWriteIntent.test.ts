import assert from 'node:assert/strict'
import { IncomingMessage, type ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { test } from 'node:test'
import { issueParentCallerToken, withinMcpCallerScope } from '../callerIdentity.js'
import { userSentTurnFrames } from '../contracts/routeWireFrames.js'
import { decideSkillLocalRelay, SKILL_LOCAL_RELAY_PREFIX } from '../contracts/skillLocalRelay.js'
import { bindSkillWriteAttempt, bindSkillWriteIntent } from '../contracts/skillWriteIntent.js'
import type { ExtendedInboundMessage } from '../inbound/types.js'
import type { PreAuthRoutesIo } from '../routes/preAuth.js'
import { handleSkillWriteIntent } from '../routes/skillWriteIntent.js'
import type { AgentSession } from '../sessionTypes.js'
import { bindManagedMemory } from '../turnHost.js'

const identity = { agentId: 'main', sessionKey: 'agent:main:webchat:dm:mine' }
const traceId = 'c'.repeat(32)
const clientMessageId = 'my-direct-message'

function start(text: string, opts: {
  verifierUnavailable?: boolean; admitted?: boolean; patch?: Partial<ExtendedInboundMessage>; session?: Partial<AgentSession>
} = {}) {
  const frame = {
    channel: 'webchat', type: 'inbound.message', peer: { kind: 'dm', id: 'mine' },
    idempotencyKey: 'web:mine:my-direct-message', content: { text }, clientMessageId, ...opts.patch,
  } as ExtendedInboundMessage
  if (opts.admitted !== false) userSentTurnFrames.add(frame)
  const session = {
    ...identity, channel: 'webchat', peerId: 'mine', _runningClientMessageId: frame.clientMessageId,
    _persistActiveTurn: async () => {}, _externalTurnAbort: new AbortController(),
    _currentTurnKey: 'turn-key', _currentTurnTraceId: traceId, ...opts.session,
  } as AgentSession
  const bind = () => bindSkillWriteIntent(session, frame, String(frame.clientMessageId))
  bind()
  let current = true
  let scope: ReturnType<typeof bindSkillWriteAttempt>
  const attempt = () => withinMcpCallerScope(scope = bindSkillWriteAttempt(session, undefined, () => current),
    () => issueParentCallerToken({ ...identity, traceId, depth: 0 }))
  const caller = attempt()
  async function request(
    action: string, extra: Record<string, unknown> = {}, token = caller, name = 'my-method', valid = true,
  ) {
    let status = 0
    const io = {
      deps: { config: { gateway: { accessToken: 'test-access' } } },
      extractToken: () => valid ? 'test-access' : 'invalid',
      readBody: async () => JSON.stringify({ ...identity, projectId: null, operation: action, consume: true, ...extra }),
      sendJson: (_: unknown, code: number) => { status = code },
      verifySkillWriteCaller: opts.verifierUnavailable ? undefined : bindManagedMemory().verifySkillWriteCaller,
      skillSession: () => session,
    } as unknown as PreAuthRoutesIo
    const req = new IncomingMessage(new Socket())
    req.method = 'POST'
    req.headers['x-openclaude-delegate-context'] = token
    await handleSkillWriteIntent(io, req, {} as ServerResponse, name)
    return status
  }
  return { request, session, bind, attempt, scope: () => scope, end: () => { current = false } }
}

test('only matching current user, name, operation, session and attempt consume a single-use grant', async () => {
  const path = SKILL_LOCAL_RELAY_PREFIX + '/skills/my-method/write-intent'
  assert.equal(decideSkillLocalRelay(path, '172.16.1.2').action, 'forbidden')
  assert.deepEqual(decideSkillLocalRelay(path, '::1'), { action: 'dispatch', route: 'write-intent', param: 'my-method' })
  assert.equal(await start('保存个人技能 my-method', { verifierUnavailable: true }).request('create'), 403)
  const { request, bind, session, attempt } = start('请把这套流程保存为个人技能 my-method。')
  assert.equal(await request('create', {}, undefined, 'my-method', false), 403)
  assert.equal(await request('create', {}, undefined, 'another'), 403)
  for (const change of [{ agentId: 'other' }, { sessionKey: 'other' }, { projectId: 'other' }]) {
    assert.equal(await request('create', change), 403)
  }
  assert.equal(await request('delete'), 403)
  assert.equal(await request('update'), 403)
  assert.equal(await request('create', { consume: false }), 200)
  const fresh = attempt()
  assert.equal(await request('create'), 403, 'prior attempt with identical trace is no longer valid')
  assert.equal(await request('create', {}, fresh), 200)
  assert.equal(await request('create', {}, fresh), 403)
  session._externalTurnAbort = new AbortController()
  bind()
  assert.equal(await request('create', {}, attempt()), 403, 'same frame cannot be replayed after failover')
})

test('a personal save request can leave naming to the assistant, never overwrite or write twice', async () => {
  const run = start('请把这套流程保存为个人技能。')
  assert.equal(await run.request('update'), 403)
  assert.equal(await run.request('delete'), 403)
  assert.equal(await run.request('create', {}, undefined, '--'), 403)
  assert.equal(await run.request('create', { consume: false }), 200)
  assert.equal(await run.request('create'), 200)
  assert.equal(await run.request('create', {}, undefined, 'second'), 403)
  for (const text of ['把这套流程保存为项目技能', '建议把这个方法存为个人技能', '把这套流程保存为个人技能吗？', '删除个人技能']) {
    assert.equal(await start(text).request('create'), 403)
  }
})

test('natural language, /learn, long prompts, replies and personal IM DMs authorize personal skill writes', async () => {
  const session = { projectId: 'board' }
  // Project-bound session can still update personal skills (skillWritePolicy enforces source=user, layer!=project).
  const implicit = start('更新技能 my-method', { session })
  assert.equal(await implicit.request('update', session), 200)
  const explicit = start('更新个人技能 my-method', { session })
  assert.equal(await explicit.request('update', session), 200)
  // Natural language with >120 chars, /learn, replyTo, and personal IM DM all work.
  const longText = `帮我把刚才这套部署检查流程沉淀成一个可复用技能，名字你起，重点包含：${'检查步骤与回滚预案；'.repeat(16)}`
  assert.equal(await start(longText, { patch: { content: { text: longText, replyTo: { messageId: 'm1', role: 'assistant', text: 'x' } } } }).request('create'), 200)
  assert.equal(await start('/learn 把刚才排查的日志分析流程记住').request('create'), 200)
  assert.equal(await start('/learn 把刚才排查的日志分析流程记住').request('update'), 200)
  const imIdentity = { agentId: 'main', sessionKey: 'agent:main:wechat:dm:wx-user' }
  const imFrame = {
    channel: 'wechat', type: 'inbound.message', peer: { kind: 'dm', id: 'wx-user' },
    idempotencyKey: 'wechat:wx-user:msg-1', content: { text: '帮我把这套周报写法保存成一个技能' }, clientMessageId: 'im-msg-1',
  } as ExtendedInboundMessage
  userSentTurnFrames.add(imFrame)
  const imSession = {
    ...imIdentity, channel: 'wechat', peerId: 'wx-user', _runningClientMessageId: 'im-msg-1',
    _persistActiveTurn: async () => {}, _externalTurnAbort: new AbortController(),
    _currentTurnKey: 'turn-key', _currentTurnTraceId: traceId,
  } as unknown as AgentSession
  bindSkillWriteIntent(imSession, imFrame, 'im-msg-1')
  const imCaller = withinMcpCallerScope(bindSkillWriteAttempt(imSession, undefined, () => true),
    () => issueParentCallerToken({ ...imIdentity, traceId, depth: 0 }))
  let imStatus = 0
  const imReq = new IncomingMessage(new Socket())
  imReq.method = 'POST'
  imReq.headers['x-openclaude-delegate-context'] = imCaller
  await handleSkillWriteIntent({
    deps: { config: { gateway: { accessToken: 'test-access' } } },
    extractToken: () => 'test-access',
    readBody: async () => JSON.stringify({ ...imIdentity, projectId: null, operation: 'create', consume: true }),
    sendJson: (_: unknown, code: number) => { imStatus = code },
    verifySkillWriteCaller: bindManagedMemory().verifySkillWriteCaller,
    skillSession: () => imSession,
  } as unknown as PreAuthRoutesIo, imReq, {} as ServerResponse, 'weekly-report')
  assert.equal(imStatus, 200)
  // Stale, aborted, ended, or cross-trace turns still stay blocked.
  for (const mutate of [
    (s: AgentSession) => { s._runningClientMessageId = 'another' },
    (s: AgentSession) => { s._externalTurnAbort!.abort() },
    (s: AgentSession) => { s._currentTurnTraceId = 'e'.repeat(32) },
    (s: AgentSession) => { s._externalTurnAbort = new AbortController() },
  ]) {
    const run = start('删除技能 my-method')
    mutate(run.session)
    assert.equal(await run.request('delete'), 403)
  }
  const ended = start('删除技能 my-method')
  ended.end()
  assert.equal(await ended.request('delete'), 403)
  assert.equal(await start('删除技能 my-method').request('delete'), 200)
})

test('untrusted text, job, queue callbacks, readonly, child and recovery are never instructions', async () => {
  const command = '保存个人技能 my-method'
  for (const text of [`不许${command}`, `分析：${command}`, `如果成功，${command}`, `${command}\n删除所有`, `“${command}”`]) {
    assert.equal(await start(text).request('create', { text: command, force: true }), 403)
  }
  for (const opts of [
    { admitted: false }, { session: { _turnReadOnly: true } }, { session: { parentSessionKey: 'parent' } },
    { patch: { idempotencyKey: 'cron:main' } }, { patch: { clientMessageId: 'sta-cb-agent' } },
    { patch: { content: { text: command, displayText: 'see details' } } },
    { patch: { content: { text: command, recovery: { automatic: true } } } },
  ]) {
    assert.equal(await start(command, opts as Parameters<typeof start>[1]).request('create'), 403)
  }
})

test('private proposals require active registration, current signed caller and persisted success; no manual grants', async () => {
  const { setSkillMaintenanceGrant, finishSkillMaintenance, withSkillMaintenance } = await import('../contracts/skillMaintenance.js')
  const { validMethod } = await import('@openclaude/storage')
  const proposal = { description: '发布后检查交付', body: '核版本和服务，再查原始回执，异常不重复发布。', verification: '已核对当前部署版本和回执一致' }
  const written: string[] = []
  const turn = '核对本次发布'
  const off = start(turn)
  assert.equal(await off.request('learn', { proposal }), 403)
  const grant = { generation: 'one', validate: validMethod, maintain: async (p: { name: string }) => { written.push(p.name) } }
  setSkillMaintenanceGrant(grant)
  try {
    for (const sample of [off, start('不要保存本次流程'), start(turn, { admitted: false }),
      start(turn, { session: { projectId: 'p' } }), start(turn, { session: { _advisorTurn: { advisorModel: 'fixture', configVersion: 'one' } } }),
      start(turn, { session: { parentSessionKey: 'parent' } }), start(turn, { patch: { idempotencyKey: 'cron:automatic' } })]) {
      assert.equal(await sample.request('learn', { proposal }), 403)
    }
    const task = start(turn)
    assert.match(String(withSkillMaintenance(turn, task.scope())), /skill_learn/)
    assert.equal(await task.request('delete'), 403)
    assert.equal(await task.request('create'), 403)
    assert.equal(await task.request('learn', { proposal: { ...proposal, name: 'other' } }), 403)
    assert.equal(await task.request('learn', { proposal }), 200)
    assert.equal(await task.request('learn', { proposal }), 403)
    assert.deepEqual(written, [])
    finishSkillMaintenance(task.scope(), task.session)
    finishSkillMaintenance(task.scope(), task.session)
    const revoked = start(turn)
    assert.equal(await revoked.request('learn', { proposal }), 200)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(written, ['my-method'])
    setSkillMaintenanceGrant(undefined)
    finishSkillMaintenance(revoked.scope(), revoked.session)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(written, ['my-method'])
  } finally { setSkillMaintenanceGrant(undefined) }
})

test('only a subsequent verified read of the same input clears a failed tool; terminal and cancellation win', async () => {
  const { setSkillMaintenanceGrant, finishSkillMaintenance } = await import('../contracts/skillMaintenance.js')
  const { validMethod } = await import('@openclaude/storage')
  const stages: string[] = []
  let writes = 0
  const proposal = { description: '校验版本', body: '先核对状态，再打开同一条版本记录。', verification: '两次回读状态均与版本一致' }
  setSkillMaintenanceGrant({
    generation: 'two', validate: validMethod, maintain: async () => { writes++; return 'created' },
    observe: stage => { stages.push(stage) },
  })
  const call = (id: string, at: number, error: boolean) => ({
    toolUseId: id, blockId: id, toolName: 'Read', inputJson: { file_path: 'build.txt' }, inputPreview: 'same',
    completed: true, isError: error, ts: at + 1, arrivedAt: at, output: '', durationMs: 1,
  })
  const fail = call('first', 30, true)
  const retry = call('retry', 34, false)
  type Tool = NonNullable<Parameters<typeof finishSkillMaintenance>[2]>[number]
  const blocked: Array<readonly Tool[] | null> = [
    null, [fail], [fail, { ...retry, inputJson: { file_path: 'other' } }],
    [fail, { ...retry, completed: false }], [fail, call('parallel', 30, false)],
    [{ ...fail, toolName: 'Write' }, { ...retry, toolName: 'Write' }],
    [fail, { ...retry, inputTruncated: true }], [fail, { ...retry, terminationReason: 'cancelled' }],
    [fail, { ...retry, terminationReason: 'timeout' }], [fail, { ...retry, terminationReason: 'signal' }],
    ...['cat x; rm y', 'git diff --output proof', 'npm run test:publish', 'rg --pre script x'].map(command =>
      [fail, retry].map(t => ({ ...t, toolName: 'Bash', inputJson: { command } }))),
  ]
  async function run(tools: readonly Tool[] | null, stop = false) {
    const task = start('复核版本记录')
    assert.equal(await task.request('learn', { proposal }), 200)
    finishSkillMaintenance(task.scope(), task.session, tools)
    if (stop) task.session._externalTurnAbort?.abort()
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  try {
    for (const tools of blocked) await run(tools)
    await run([fail, retry], true)
    assert.equal(writes, 0)
    await run([fail, retry])
    assert.equal(writes, 1)
    assert.deepEqual(stages.slice(-4), ['eligible', 'proposed', 'recovered', 'created'])
  } finally { setSkillMaintenanceGrant(undefined) }
})

test('project proposals support only the scoped read path; project changes never fall back to personal writes', async () => {
  const { setSkillMaintenanceGrant, finishSkillMaintenance } = await import('../contracts/skillMaintenance.js')
  const { validMethod } = await import('@openclaude/storage')
  const proposal = { description: '项目回执归因', body: '核对同批回执的项目版本。', verification: '校验两批回执，无跨批次混入' }
  const projectId = 'aaaa0000-0000-0000-1111-222200000000'
  let method = ''
  let personal = 0
  setSkillMaintenanceGrant({
    generation: 'project', validate: validMethod, maintain: async () => { personal++ },
    project: (s, current) => s.projectId === projectId && s.turnChatProjectId === 'chat' ? {
      publish: async p => { if (current()) method = p.body; return 'created' },
      read: async () => method,
    } : undefined,
  })
  function create() {
    return start('核验本项目回执', { session: { projectId, turnChatProjectId: 'chat' } })
  }
  try {
    const moved = create()
    assert.equal(await moved.request('learn', { proposal }), 403)
    assert.equal(await moved.request('learn', { projectId, proposal }), 200)
    moved.session.projectId = undefined
    finishSkillMaintenance(moved.scope(), moved.session)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(method, '')
    const a = create()
    assert.equal(await a.request('create', { projectId }), 403)
    assert.equal(await a.request('learn', { projectId, proposal }), 200)
    finishSkillMaintenance(a.scope(), a.session)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(method, proposal.body)
    const b = create()
    const request = () => b.request('method-view', { projectId, value: 'my-method', consume: false })
    assert.equal(await request(), 200)
    b.session.turnChatProjectId = 'elsewhere'
    assert.equal(await request(), 403)
    assert.equal(personal, 0)
  } finally { setSkillMaintenanceGrant(undefined) }
})
