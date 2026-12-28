import { strict as assert } from 'node:assert'
import { type TestContext, test } from 'node:test'
import type { WebSocket } from 'ws'
import { dingCards } from '../chatApps/dingCard.js'
import type { Incoming } from '../chatApps/protocol.js'
import { dingtalk } from '../chatApps/stream.js'

const dm = {
  conversationType: '1',
  senderId: 'paired-encrypted-id',
  senderStaffId: 'staff-1',
  conversationId: 'not-a-person',
}
const group = { ...dm, conversationType: '2', conversationId: 'cid+abc/123==', isInAtList: true }

function harness(t: TestContext) {
  const controller = new AbortController()
  const bot = { id: 'app-1', secret: 'test-only', sender: dm.senderId }
  const connection = { bot, signal: controller.signal }
  const card = dingCards(connection)
  const calls: Array<Record<string, any>> = []
  let authorize = 0
  let rejectNext = 0
  let delivered = true
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    assert.equal(init.signal?.aborted, false)
    const body = JSON.parse(String(init.body))
    if (url === 'https://api.dingtalk.com/v1.0/gateway/connections/open')
      return Response.json({ ticket: 'test', endpoint: 'wss://gateway.dingtalk.com/connect' })
    if (url === 'https://api.dingtalk.com/v1.0/oauth2/accessToken') {
      authorize++
      assert.deepEqual(body, { appKey: bot.id, appSecret: bot.secret })
      return Response.json({ accessToken: 'fake-tenant-token', expireIn: 7200 })
    }
    const create = init.method === 'POST'
    assert.equal(init.method, create ? 'POST' : 'PUT')
    const route = create ? 'createAndDeliver' : 'update'
    assert.equal(url, `https://api.dingtalk.com/v1.0/card/ai/instances/${route}`)
    assert.equal(new Headers(init.headers).get('x-acs-dingtalk-access-token'), 'fake-tenant-token')
    calls.push(body)
    if (rejectNext) {
      const status = rejectNext
      rejectNext = 0
      return Response.json({}, { status })
    }
    const result = create
      ? { outTrackId: body.outTrackId, deliverResults: [{ success: delivered }] }
      : { outTrackId: body.outTrackId, flowStatus: body.flowStatus }
    return Response.json({ success: true, result })
  })
  return {
    card,
    connection,
    calls,
    abort: () => controller.abort(),
    authorizations: () => authorize,
    reject: (status: number) => {
      rejectNext = status
    },
    undeliverable: () => {
      delivered = false
    },
  }
}

test('DingTalk sends A2UI to one staff ID, replacing data on the same card through FINISH', async (t) => {
  const { connection, calls, authorizations } = harness(t)
  const events: Incoming[] = []
  await dingtalk(
    {
      ...connection,
      state: () => {},
      notify: () => {},
      cursor: async () => {},
      deliver: async (message) => {
        events.push(message)
      },
    },
    async (_c, _url, _domain, make) => {
      const handler = make(() => {})
      for (const callback of [dm, group]) {
        const data = JSON.stringify({
          ...callback,
          msgId: `msg${callback.conversationType}`,
          text: { content: 'hello' },
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=test',
        })
        const frame = {
          type: 'CALLBACK',
          headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'a' },
          data,
        }
        handler.message(
          { send: () => {} } as unknown as WebSocket,
          Buffer.from(JSON.stringify(frame)),
        )
      }
    },
  )
  const update = events[0].stream!
  assert.equal(authorizations(), 0)
  await update('开头', false)
  await update('开头…', false)
  await update('最终内容\n"你好"', true)
  const [created, preview, final] = calls
  assert.equal(created.openSpaceId, 'dtv1.card//im_robot.staff-1')
  assert.deepEqual(created.imRobotOpenDeliverModel, { robotCode: 'app-1' })
  assert.equal(created.imGroupOpenDeliverModel, undefined)
  assert.equal(created.imRobotOpenSpaceModel.supportForward, false)
  assert.match(created.summary, /8\.5\.10/)
  assert.equal(created.a2uiMessages.length, 3)
  assert.equal(JSON.parse(created.a2uiMessages[1]).updateDataModel.value.text, '开头')
  assert.equal(preview.flowStatus, 'INPUTTING')
  assert.equal(final.flowStatus, 'FINISH')
  assert.equal(preview.outTrackId, created.outTrackId)
  assert.equal(final.outTrackId, created.outTrackId)
  assert.notEqual(preview.outUpdateId, final.outUpdateId)
  const model = JSON.parse(final.a2uiMessages[0]).updateDataModel
  assert.equal(model.path, '/text')
  assert.equal(model.value, '最终内容\n"你好"')
  assert.equal(final.a2uiMessages.length, 1)
  assert.equal(final.openSpaceId, undefined)
  await events[1].stream!('群内回复', false)
  assert.equal(calls[3].openSpaceId, 'dtv1.card//im_group.cid+abc/123==')
  assert.equal(calls[3].imRobotOpenDeliverModel, undefined)
  assert.deepEqual(calls[3].imGroupOpenDeliverModel, { robotCode: 'app-1' })
  assert.notEqual(calls[3].outTrackId, created.outTrackId)
  assert.equal(authorizations(), 1)
})

test('DingTalk never infers a card destination from a webhook, encrypted ID or untrusted target', (t) => {
  const { card, authorizations } = harness(t)
  for (const invalid of [
    { ...dm, senderStaffId: undefined },
    { ...dm, senderId: 'someone-else' },
    { ...dm, senderStaffId: 'other;im_group.somewhere' },
    { ...dm, senderCorpId: 'outside', chatbotCorpId: 'app-corp' },
    { ...dm, robotCode: 'another-app' },
    { ...group, isInAtList: false },
    { ...group, conversationId: '' },
    { ...group, conversationId: 'cid;im_robot.other' },
    { ...group, conversationType: '3' },
  ])
    assert.equal(card(invalid), undefined)
  assert.equal(authorizations(), 0)
})

test('DingTalk checks per-destination delivery; no second card is created when finalizing after rejection', async (t) => {
  const h = harness(t)
  h.undeliverable()
  const send = h.card(dm)!
  await assert.rejects(send('preview', false))
  await assert.rejects(send('final', true))
  assert.equal(h.calls.length, 1)
})

test('DingTalk optional card permission denial suppresses more attempts on this channel', async (t) => {
  const h = harness(t)
  h.reject(403)
  await assert.rejects(h.card(dm)!('preview', false))
  assert.equal(h.card(dm), undefined)
  assert.equal(h.calls.length, 1)
})

test('DingTalk can finalize after a failed patch but never writes after unbinding', async (t) => {
  const h = harness(t)
  const send = h.card(group)!
  await send('first', false)
  h.reject(429)
  await assert.rejects(send('second', false))
  await send('final', true)
  assert.equal(h.calls[2].flowStatus, 'FINISH')
  assert.equal(h.calls[2].outTrackId, h.calls[0].outTrackId)
  const pending = h.card(dm)!
  h.abort()
  await assert.rejects(pending('late', false))
  assert.equal(h.calls.length, 3)
})
