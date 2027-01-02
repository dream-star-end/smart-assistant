import '../../__tests__/fixtures/isolatedGatewayHome.js'
import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import type { ClusterOutcome, ClusterOutcomeRequest } from '@openclaude/protocol'
import {
  createProject,
  createTicket,
  getTicket,
  openTaskboardDb,
  updateTicket,
} from '../../taskboard/db/index.js'
import { AssistantCallbackInbox } from '../callbackInbox.js'
import { createClusterBoardLookup } from '../clusterBoard.js'
import { AssistantClusterRuntime, type ClusterWakeOptions } from '../clusterRuntime.js'

const uid = '42'
const ui = {
  kind: 'ui',
  before: '保存按钮在底部',
  after: '保存按钮移到顶部',
  impact: '手机上不用滚动也能保存',
  evidence: '移动端设置页改前改后截图',
}
const metric = {
  kind: 'metric',
  name: '首屏时间',
  unit: 'ms',
  before: 1200,
  after: 1800,
  target: 1500,
  better: 'lower',
  impact: '用户打开会话等待变长',
  evidence: '同设备同入口各实测20次',
}
const report = (fields: object, topic = 'settings') =>
  `[[UPDATE:${topic}]]\n体验：${JSON.stringify(fields)}\n设置页体验对比\n证据：内部核验记录`
const diskAlert = '[[ALERT:storage]]\nP1 根盘可用仅 5.18 GiB，使用率 98%\n下一步：复核容量'
const recovery =
  '[[RESOLVED:storage]]\n容量恢复，已连续一小时无回落\n证据：两次实测可用 43.16 GiB，使用率 78% 低于 88% 告警线'

function setup(t: TestContext, legacy = false) {
  const inbox = new AssistantCallbackInbox(':memory:')
  const store = inbox.cluster
  if (!legacy) store.enableExperienceReview(uid)
  const board = openTaskboardDb(':memory:')
  const member = (userId: string) => {
    inbox.setPrimarySession({
      userId,
      sessionId: `primary-${userId}`,
      agentId: 'main',
      title: '助理',
    })
    return store.createNode(userId, { name: '质量总监', reportMode: 'direct' }).node.id
  }
  const qa = member(uid)
  const contexts: string[] = []
  const notices: string[] = []
  const runtime = new AssistantClusterRuntime({
    store,
    inbox,
    lookupTickets: createClusterBoardLookup(uid, () => board),
    dispatchDelegate: async ({ context }) => ({ jobId: `review-${contexts.push(context ?? '')}` }),
    notifyMainChat: ({ summary }) => notices.push(summary),
  })
  t.after(() => {
    runtime.stop()
    inbox.close()
    board.close()
  })
  const snapshot = (owner = uid) => runtime.getSnapshot(owner)
  const item = (topic = 'settings', owner = uid) => {
    const result = snapshot(owner).outcomes?.find((o) => o.topic === topic)
    assert.ok(result, topic)
    return result
  }
  const run = async (
    summary: string,
    options: ClusterWakeOptions = { triggerKind: 'interval' },
    node = qa,
    owner = uid,
  ) => {
    const job = await runtime.wakeNode(owner, node, options)
    assert.ok(job.jobId)
    assert.equal(await runtime.onJobTerminal(job.jobId, { state: 'done', summary }), true)
  }
  const change = (
    row: ClusterOutcome,
    action: ClusterOutcomeRequest['action'],
    owner = uid,
    identifier?: string,
  ) =>
    runtime.handleHttp('clusterCommand', owner, '', {
      outcome: {
        id: row.id,
        expectedVersion: row.version,
        action,
        ...(identifier ? { identifier } : {}),
      },
    })
  return {
    inbox,
    board,
    store,
    qa,
    member,
    snapshot,
    item,
    run,
    change,
    notices,
    contexts,
    runtime,
  }
}

test('adoption clears legacy approval noise without sending, marking as read, or certifying unverified work', async (t) => {
  const h = setup(t, true)
  await h.run('[[ALERT:capacity-risk]]\n容量告警扩大，独立复验部分通过')
  await h.run(recovery)
  await h.run('[[RESOLVED:other]]\n据称已恢复，待补证据')
  assert.equal(h.item('storage').state, 'verify')
  assert.equal(h.inbox.countUnread(uid), 3)
  const ledger = h.inbox.listRecentItems(uid)
  h.store.enableExperienceReview(uid)
  assert.equal(h.item('storage').state, 'closed')
  assert.match(h.item('storage').evidence ?? '', /43\.16/)
  assert.equal(h.item('capacity-risk').state, 'following')
  assert.notEqual(h.item('other').state, 'closed')
  assert.equal(h.snapshot().outcomes?.filter((o) => o.review).length, 0)
  assert.equal(h.inbox.countUnread(uid), 0)
  const once = h.snapshot()
  h.store.enableExperienceReview(uid)
  assert.deepEqual(h.snapshot().outcomes, once.outcomes)
  assert.deepEqual(h.inbox.listRecentItems(uid), ledger)
  assert.equal(h.contexts.length, 3)
})

test('capacity and verification work stays with the worker; only evidenced recovery closes it', async (t) => {
  const h = setup(t)
  await h.run(diskAlert)
  const issue = h.item('storage')
  assert.equal(h.snapshot().reviewPolicy, 'experience')
  assert.equal(issue.ownerNodeId, h.qa)
  assert.equal(issue.state, 'following')
  assert.equal(issue.review, undefined)
  await assert.rejects(h.change(issue, 'accept'))
  await h.run('[[RESOLVED:storage]]\n复核未完成，缺少证据')
  assert.notEqual(h.item('storage').state, 'closed')
  assert.match(h.contexts[1]!, /storage/)
  await h.run(recovery)
  const done = h.item('storage')
  assert.equal(done.state, 'closed')
  assert.equal(done.review, undefined)
  assert.match(done.evidence ?? '', /43\.16/)
  assert.equal(done.count, 3)
  assert.equal(h.store.journal.reports(uid).length, 3)
  assert.equal(h.inbox.listRecentItems(uid).length, 0)
  assert.equal(h.inbox.countUnread(uid), 0)
  assert.deepEqual(h.notices, [])
})

test('an internal hub handoff must not create a second route to the main chat', async (t) => {
  const h = setup(t)
  await h.run(
    '构建已成功，继续等待容器切换。',
    { triggerKind: 'edge', fromNodeName: '发布管家' },
    'hub',
  )
  assert.deepEqual(h.notices, [])
  assert.equal(h.inbox.listRecentItems(uid).length, 0)
})

test('only a regression or a missed goal needs review; measured recovery clears the active notice', async (t) => {
  const h = setup(t)
  await h.run(report({ ...metric, after: 1400 }))
  const regression = h.item().review
  assert.ok(regression?.kind === 'metric')
  assert.equal(regression.regressed, true)
  assert.equal(regression.missed, false)
  assert.equal(h.inbox.countUnread(uid), 1)
  await h.run(report({ ...metric, before: 2100, after: 1800, impact: '首次打开仍超目标' }))
  const missed = h.item().review
  assert.ok(missed?.kind === 'metric')
  assert.equal(missed.regressed, false)
  assert.equal(missed.missed, true)
  assert.equal(h.inbox.countUnread(uid), 1)
  const message = String(h.inbox.listUnreadCompleted(uid)[0]?.payload.output)
  for (const part of ['首屏时间', '2100', '1800', '1500', '首次打开仍超目标'])
    assert.ok(message.includes(part))
  assert.doesNotMatch(message, /内部核验记录|"kind"/)
  await h.run(report({ ...metric, before: 1800, after: 1200, impact: '用户打开会话更快' }))
  const done = h.item()
  assert.equal(done.review, undefined)
  assert.equal(done.state, 'closed')
  assert.ok(done.evidence)
  assert.equal(h.inbox.countUnread(uid), 0)
  assert.equal(h.inbox.listRecentItems(uid).length, 2)
  assert.deepEqual(h.notices, [])
})

test('an improvement meeting the goal creates no inbox item, even for a direct-report worker', async (t) => {
  const h = setup(t)
  await h.run(report({ ...metric, before: 1800, after: 1500, impact: '首屏等待变短' }))
  assert.equal(h.item().review, undefined)
  assert.equal(h.item().state, 'closed')
  assert.equal(h.inbox.listRecentItems(uid).length, 0)
  assert.deepEqual(h.notices, [])
})

test('a UI decision survives internal progress; stale acceptance fails and one current acceptance suffices', async (t) => {
  const h = setup(t)
  await h.run(report(ui))
  const original = h.item()
  assert.deepEqual(original.review, {
    kind: 'ui',
    before: ui.before,
    after: ui.after,
    impact: ui.impact,
  })
  assert.equal(h.inbox.countUnread(uid), 1)
  await h.run('[[UPDATE:settings]]\nCI 校验已完成，构建日志已归档')
  assert.deepEqual(h.item().review, original.review)
  assert.equal(h.inbox.countUnread(uid), 1)
  await assert.rejects(h.change(original, 'accept'), /CONFLICT/)
  await h.change(h.item(), 'accept')
  assert.equal(h.item().state, 'closed')
  assert.equal(h.item().review, undefined)
  assert.equal(h.inbox.countUnread(uid), 0)
  await h.run(report(ui))
  assert.equal(h.item().review, undefined)
  assert.equal(h.inbox.listRecentItems(uid).length, 1)
  await h.run(report({ ...ui, after: '保存按钮移到操作栏' }))
  assert.equal(h.item().review?.after, '保存按钮移到操作栏')
  assert.equal(h.inbox.countUnread(uid), 1)
})

test('return leaves follow-up to the worker without asking twice or launching another job', async (t) => {
  const h = setup(t)
  await h.run(report(ui))
  await h.change(h.item(), 'return')
  assert.equal(h.item().review, undefined)
  assert.equal(h.item().state, 'following')
  assert.equal(h.item().ownerNodeId, h.qa)
  assert.equal(h.contexts.length, 1)
  await h.run(report(ui))
  assert.equal(h.item().review, undefined)
  assert.equal(h.inbox.countUnread(uid), 0)
  assert.equal(h.inbox.listRecentItems(uid).length, 1)
})

test('a linked board and a UI decision have separate authority; neither can approve the other', async (t) => {
  const h = setup(t)
  const project = createProject(h.board, { key: 'QA', name: '验证' })
  const ticket = createTicket(h.board, {
    projectId: project.id,
    title: '重排保存按钮',
    type: 'chore',
    reporter: 'user',
  })
  await h.run(report(ui))
  await h.change(h.item(), 'link', uid, ticket.identifier)
  await h.change(h.item(), 'accept')
  assert.equal(h.item().state, 'following')
  assert.equal(h.item().review, undefined)
  assert.deepEqual(getTicket(h.board, ticket.id), ticket)
  await h.run(report({ ...ui, after: '保存按钮改到底部固定栏' }))
  assert.equal(h.item().review?.kind, 'ui')
  updateTicket(h.board, ticket.id, ticket.version, { status: 'done' })
  await h.runtime.tick()
  assert.equal(h.item().review?.kind, 'ui')
  assert.notEqual(h.item().state, 'closed')
  assert.equal(h.inbox.countUnread(uid), 1)
  assert.equal(h.contexts.length, 2)
})

test('trials and conversations never ask for review, and the policy cannot leak to another owner', async (t) => {
  const h = setup(t)
  await h.run(report(ui), { trial: true })
  await h.run(report(ui), { conversation: true, prompt: '仅私聊' })
  await h.run('HEARTBEAT_OK')
  assert.equal(h.snapshot().outcomes?.length, 0)
  assert.equal(h.inbox.listRecentItems(uid).length, 0)
  const other = '43'
  const another = h.member(other)
  await h.run(diskAlert, { triggerKind: 'interval' }, another, other)
  assert.equal(h.snapshot(other).reviewPolicy, undefined)
  assert.equal(h.item('storage', other).state, 'open')
  assert.equal(h.inbox.countUnread(other), 1)
  await h.run(report(ui))
  await assert.rejects(h.change(h.item(), 'accept', other))
  assert.equal(h.item().review?.kind, 'ui')
  assert.equal(h.inbox.countUnread(uid), 1)
})

test('a new baseline does not erase a regression, and a raw webhook cannot approve or request review', async (t) => {
  const h = setup(t)
  await h.run(report(ui), { triggerKind: 'webhook' })
  assert.equal(h.item().review, undefined)
  assert.equal(h.inbox.countUnread(uid), 0)
  await h.run(report({ ...metric, target: undefined }, 'screen'))
  const first = h.item('screen')
  assert.equal(first.review?.kind, 'metric')
  assert.doesNotMatch(h.store.journal.reports(uid)[0]!.text, /"kind"|体验：\{/)
  await h.run(report({ ...metric, target: undefined, before: 1800, after: 1800 }, 'screen'))
  assert.deepEqual(h.item('screen').review, first.review)
  await h.run(report({ ...metric, target: undefined, before: 1800, after: 1000 }, 'screen'))
  assert.equal(h.item('screen').state, 'closed')
  assert.equal(h.inbox.countUnread(uid), 0)
})
