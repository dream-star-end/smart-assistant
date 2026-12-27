import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createIlinkDirectSession, type IlinkDirectMessage } from '../index.js'

const dm = {
  from_user_id: 'first@im.wechat',
  context_token: 'incoming',
  message_id: 42,
  item_list: [{ type: 1, text_item: { text: 'hello' } }],
}

test('direct inbox commits each delivered batch, binds replies and reads the live DM target', async (t) => {
  const abort = new AbortController()
  const events: IlinkDirectMessage[] = []
  const cursors: string[] = []
  const sent: [string, string][] = []
  let ack: object = { ret: 0 }
  let cursor = 'initial'
  let target: { senderId: string; contextToken: string } | null = null
  const session = createIlinkDirectSession({
    botToken: 'test-only',
    get cursor() { return cursor },
    get notificationTarget() { return target },
  })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/sendmessage')) {
      sent.push([body.msg.to_user_id, body.msg.context_token])
      return Response.json(ack)
    }
    assert.ok(url.endsWith('/getupdates'))
    cursors.push(body.get_updates_buf)
    if (cursors.length > 1) {
      abort.abort()
      return Response.json({ msgs: [dm], get_updates_buf: 'discard-late-poll' })
    }
    return Response.json({
      msgs: [
        { ...dm, group_id: 'group' },
        { ...dm, context_token: '' },
        { ...dm, from_user_id: 'invalid@im.other' },
        dm,
      ],
      get_updates_buf: 'next',
    })
  })
  await assert.rejects(session.notify('before binding'), /missing DM/)
  const result = await session.run({
    signal: abort.signal,
    online: () => {},
    receive: async (message) => { events.push(message) },
    saveCursor: async (next) => {
      assert.equal(events.length, 1)
      cursor = next
    },
  })
  assert.equal(result, 'stopped')
  assert.equal(cursor, 'next')
  assert.deepEqual(cursors, ['initial', 'next'])
  assert.deepEqual(events.map(m => [m.id, m.senderId, m.text]), [['42', 'first', 'hello']])
  target = { senderId: 'bound', contextToken: 'current' }
  await session.notify('proactive')
  await events[0]!.reply('reply')
  assert.deepEqual(sent, [['bound@im.wechat', 'current'], ['first@im.wechat', 'incoming']])
  for (ack of [{ ret: 1 }, { errcode: 1 }]) await assert.rejects(session.notify('fail'), /ilink rejected/)
})

test('direct inbox does not acknowledge failed delivery', async (t) => {
  const session = createIlinkDirectSession({ botToken: 'test-only', notificationTarget: null })
  let polls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    assert.equal(++polls, 1)
    return Response.json({ msgs: [dm], get_updates_buf: 'next' })
  })
  await assert.rejects(session.run({
    signal: new AbortController().signal,
    online: () => {},
    receive: async () => { throw new Error('not delivered') },
    saveCursor: async () => assert.fail('cursor must not advance'),
  }), /not delivered/)
})

test('a missing ticket or late getconfig must not start typing after the reply', async t => {
  const session = createIlinkDirectSession({ botToken: 'test-only', notificationTarget: null })
  const abort = new AbortController()
  const requests: string[] = []
  let config = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(new URL(url).pathname)
    if (url.endsWith('/getupdates')) return Response.json({
      msgs: [dm, { ...dm, message_id: 43 }],
      get_updates_buf: 'next',
    })
    if (url.endsWith('/getconfig')) return Response.json(++config === 1 ? {} : { typing_ticket: 'late' })
    return Response.json({ ret: 0 })
  })
  await session.run({
    signal: abort.signal,
    online: () => {},
    receive: async message => {
      const started = message.typing(true)
      if (message.id === '42') {
        await started
        await message.typing(true)
      }
      await message.typing(false)
      await started
      await message.reply('done')
    },
    saveCursor: async () => abort.abort(),
  })
  assert.deepEqual(requests, [
    '/ilink/bot/getupdates',
    '/ilink/bot/getconfig', '/ilink/bot/sendmessage',
    '/ilink/bot/getconfig', '/ilink/bot/sendmessage',
  ])
})

test('typing cancellation waits for a START already on the wire even when its ACK fails', async t => {
  const session = createIlinkDirectSession({ botToken: 'test-only', notificationTarget: null })
  const abort = new AbortController()
  const statuses: number[] = []
  let sent!: () => void
  let resume!: () => void
  const inFlight = new Promise<void>(resolve => { sent = resolve })
  const gate = new Promise<void>(resolve => { resume = resolve })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/getupdates')) return Response.json({ msgs: [dm], get_updates_buf: 'next' })
    if (url.endsWith('/getconfig')) return Response.json({ typing_ticket: 'incoming-only' })
    const { status } = JSON.parse(String(init.body))
    statuses.push(status)
    if (status === 1) {
      sent()
      await gate
      return Response.json({ ret: 1 })
    }
    return Response.json({ ret: 0 })
  })
  await session.run({
    signal: abort.signal,
    online: () => {},
    receive: async message => {
      const start = assert.rejects(message.typing(true), /typing rejected/)
      await inFlight
      const stop = message.typing(false)
      await Promise.resolve()
      assert.deepEqual(statuses, [1])
      resume()
      await Promise.all([start, stop])
      await message.typing(true)
    },
    saveCursor: async () => abort.abort(),
  })
  assert.deepEqual(statuses, [1, 2])
})
