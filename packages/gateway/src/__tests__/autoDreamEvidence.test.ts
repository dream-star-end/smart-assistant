import './fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { test } from 'node:test'
import { sha256Hex } from '@openclaude/kernel'
import {
  getSessionsDb, indexTurn, KernelFileLockBusyError, MemoryDir,
  paths, ProjectMemoryLedger, recordAutoDreamSuccessfulSession,
} from '@openclaude/storage'
import { AutoDreamService } from '../autoDream.js'
import { createDreamService } from '../autoDreamGatewayServices.js'
import { AutoDreamPolicyClient } from '../autoDreamPolicy.js'
import { memoryControls } from '../contracts/featurePorts.js'
import { GatewayRuntimeState } from '../gatewayRuntimeState.js'
import { installMemoryControlsPort } from '../memoryTurnObserver.js'
import { verifiedMemoryOrigin } from '../memoryProvenance.js'

GatewayRuntimeState.installFeaturePorts()
const { installAssistantBoardPort } = await import('../taskboard/hostBindings.js')
installAssistantBoardPort()
installMemoryControlsPort()

const userId = 'c:401'
const policy = {
  enabled: true, mode: 'legacy_memory_v1', modelId: 'test', modelName: 'test',
  minNewSessions: 1, minIntervalHours: 24,
}
const note = (file: string, text: string, evidence?: string) => ({
  file, name: text, description: text, type: 'feedback', body: text, evidence,
})
async function turn(agentId: string, id: number, userText: string, projectId?: string) {
  const peerId = `${agentId}-peer-${id}`
  const sessionKey = `${agentId}-session-${id}`
  const db = await getSessionsDb()
  db.prepare('INSERT INTO client_sessions(id,user_id,agent_id,created_at,last_at,updated_at) VALUES(?,?,?,1,1,1)')
    .run(peerId, userId, agentId)
  const assistantText = '收到。'
  await indexTurn(sessionKey, 1, userText, assistantText)
  const markerSeq = await recordAutoDreamSuccessfulSession({
    agentId, sessionId: sessionKey, channel: 'webchat', completedAt: Date.now(),
    source: { userId, projectId: projectId ?? null, turnIdx: 1, userHash: sha256Hex(userText), peerId: projectId ? undefined : peerId },
  })
  return { agentId, userId, sessionKey, peerId, channel: 'webchat', markerSeq, userText, assistantText, projectId }
}

function extractor(upserts: ReturnType<typeof note>[]) {
  let calls = 0
  const create = () => new AutoDreamService({
    policyClient: { get: async () => policy } as never,
    runModel: async () => {
      calls++
      return JSON.stringify({ upserts, deletes: [], summary: '' })
    },
  })
  return { create, calls: () => calls }
}

async function interrupt(runner: ReturnType<typeof extractor>, trigger: Awaited<ReturnType<typeof turn>>) {
  const original = MemoryDir.prototype.applyAutoAdds
  try {
    MemoryDir.prototype.applyAutoAdds = async () => { throw new KernelFileLockBusyError() }
    await runner.create().maybeSchedule(trigger)
  } finally {
    MemoryDir.prototype.applyAutoAdds = original
  }
}

test('learning locates literal evidence on the original slice across whitespace changes', () => {
  const { locateEvidenceSpan } = memoryControls()
  const text = '要求：周报 [A+B]。\n另附 C++\t 图表。'
  assert.deepEqual(locateEvidenceSpan(text, '周报 [A+B]'), { start: 3, length: '周报 [A+B]'.length })
  assert.deepEqual(locateEvidenceSpan(text, '另附 C++ 图表'), {
    start: text.indexOf('另附'), length: '另附 C++\t 图表'.length,
  })
  assert.equal(locateEvidenceSpan(text, '另附 C+ 图表'), undefined)
})

test('gateway delegates a media scan only for authorized legacy learning triggers', async t => {
  const scans: string[] = []
  const service = createDreamService({
    runModel: async () => '', inflightSurface: () => undefined, log: () => {},
    indexMedia: trigger => { scans.push(trigger.sessionKey) },
  })
  const trigger = {
    agentId: 'scan', userId, sessionKey: 'scan-current', channel: 'webchat', userText: '', assistantText: '',
  }
  let current: Awaited<ReturnType<AutoDreamPolicyClient['get']>> = null
  t.mock.method(AutoDreamPolicyClient.prototype, 'get', async () => current)
  await service.maybeSchedule(trigger)
  current = { ...policy, mode: 'optimizer_v2', enabled: true }
  await service.maybeSchedule(trigger)
  assert.deepEqual(scans, [])
  current = { ...policy, mode: 'legacy_memory_v1', enabled: true }
  await service.maybeSchedule(trigger)
  current = { enabled: false }
  await service.maybeSchedule(trigger)
  assert.deepEqual(scans, [trigger.sessionKey])
})

test('deferred commit revalidates the unique user source without persisting the quotation or paying again', async () => {
  const agent = 'origin-replay'
  await turn(agent, 1, '请将每周的说明控制在一页。')
  const quote = '长期都要保留与上周的数据对比'
  const trigger = await turn(agent, 2, `还有，${quote}。`)
  const runner = extractor([note('compare.md', '周报附上环比', quote)])
  await interrupt(runner, trigger)
  const state = await readFile(paths.agentAutoDreamState(agent), 'utf8')
  assert.ok(JSON.parse(state).prepared)
  assert.equal(state.includes(quote), false)
  await runner.create().maybeSchedule(trigger)
  assert.equal(runner.calls(), 1)
  const row = await new MemoryDir(agent).read('compare.md')
  assert.ok(row)
  assert.deepEqual(await verifiedMemoryOrigin(userId, agent, 'compare.md', row.content), {
    sourceSessionVerified: true, sourceSessionId: trigger.peerId,
  })
})

test('a changed prepared item cannot reuse a valid citation, or trigger a new paid call', async () => {
  const agent = 'origin-mismatch'
  const trigger = await turn(agent, 1, '请长期保留统计口径。')
  const runner = extractor([note('stats.md', '统计口径', '长期保留统计口径')])
  await interrupt(runner, trigger)
  const path = paths.agentAutoDreamState(agent)
  const state = JSON.parse(await readFile(path, 'utf8'))
  const proposal = JSON.parse(state.prepared.output)
  proposal.upserts[0].body = '完全不同的内容'
  state.prepared.output = JSON.stringify(proposal)
  await writeFile(path, JSON.stringify(state))
  await runner.create().maybeSchedule(trigger)
  assert.equal(runner.calls(), 1)
  assert.equal((await runner.create().getPublicStatus(agent)).status, 'failed')
  assert.equal(await new MemoryDir(agent).read('stats.md'), null)
})

test('temporary scope outside the quote is not a lasting preference; unrelated stable evidence still saves', async () => {
  const agent = 'one-time'
  await turn(agent, 1, '仅限这一次，周报统一改成英文。')
  const trigger = await turn(agent, 2, '今后所有表格保留两位小数。')
  const runner = extractor([
    note('locale.md', '用户的周报语言为英文', '周报统一改成英文'),
    note('precision.md', '表格精度规则', '所有表格保留两位小数'),
  ])
  await runner.create().maybeSchedule(trigger)
  const dir = new MemoryDir(agent)
  assert.ok(await dir.read('precision.md'))
  assert.equal(await dir.read('locale.md'), null)
})

test('an unquoted proposal cannot turn a one-off exception into a permanent default', async () => {
  const agent = 'just-once'
  const trigger = await turn(agent, 1, 'Use a table for this response only.')
  await extractor([note('format.md', 'Always use tables')]).create().maybeSchedule(trigger)
  assert.equal(await new MemoryDir(agent).read('format.md'), null)
})

test('a correction cannot overwrite a manually edited note or store an incompatible duplicate', async () => {
  const agent = 'manual-guard'
  const dir = new MemoryDir(agent)
  const original = '---\nname: 周报格式\ndescription: 周报格式\ntype: feedback\n---\n周报用表格。'
  assert.ok((await dir.write('manual.md', original)).ok)
  const trigger = await turn(agent, 1, '以后周报格式改成纯文本。')
  await extractor([{ ...note('other.md', '周报格式', '周报格式改成纯文本'), body: '改成纯文本。' }])
    .create().maybeSchedule(trigger)
  assert.equal((await dir.read('manual.md'))?.content, original)
  assert.equal(await dir.read('other.md'), null)
})

test('project candidates cite their own turn, not the first session of the batch', async () => {
  const prev = process.env.OC_PROJECT_CONTEXT
  process.env.OC_PROJECT_CONTEXT = '1'
  const { openTaskboardDb } = await import('../taskboard/db/index.js')
  const { createProject } = await import('../taskboard/db/projects.js')
  const db = openTaskboardDb(paths.taskboardDb)
  try {
    const project = createProject(db, { key: 'DEMO', name: '演示项目' })
    const agent = 'project-proof'
    await turn(agent, 1, '默认输出英语周报。', project.id)
    const trigger = await turn(agent, 2, '默认输出季度财务汇总。', project.id)
    const named = note('quarter.md', '财务汇总', '默认输出季度财务汇总')
    const unknown = note('references.md', '引用文献')
    const runner = extractor([named, unknown])
    await runner.create().maybeSchedule(trigger)
    const entries = new ProjectMemoryLedger(db).listCandidates(project.id)
    assert.equal(entries.find(x => x.slug === named.file)?.sourceSession, trigger.sessionKey)
    assert.equal(entries.find(x => x.slug === unknown.file)?.sourceSession, null)
  } finally {
    db.close()
    if (prev == null) Reflect.deleteProperty(process.env, 'OC_PROJECT_CONTEXT')
    else process.env.OC_PROJECT_CONTEXT = prev
  }
})

test('week-specific language switch stays temporary despite a short quotation', async () => {
  const agent = 'week-exception'
  const trigger = await turn(agent, 1, '本周单独用英文撰写周报，下期恢复中文。')
  await extractor([note('language.md', '周报长期用英文', '用英文撰写周报')]).create().maybeSchedule(trigger)
  assert.equal(await new MemoryDir(agent).read('language.md'), null)
})

test('one temporary turn does not veto unrelated unquoted notes in the same batch', async () => {
  const agent = 'mixed-unquoted'
  await turn(agent, 1, '仅限这一次，周报统一改成英文。')
  const trigger = await turn(agent, 2, '今后所有表格保留两位小数。')
  const runner = extractor([
    note('locale.md', '用户的周报语言为英文'),
    note('precision.md', '表格保留两位小数'),
  ])
  await runner.create().maybeSchedule(trigger)
  const dir = new MemoryDir(agent)
  assert.ok(await dir.read('precision.md'))
  assert.equal(await dir.read('locale.md'), null)
})
