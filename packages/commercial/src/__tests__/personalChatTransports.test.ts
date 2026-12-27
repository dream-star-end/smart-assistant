import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import type { WebSocket } from 'ws'
import type { QQBot } from '@tencent-connect/qqbot-nodejs'
import { type Channel, type Incoming } from '../chatApps/protocol.js'
import { wechat, qq } from '../chatApps/personal.js'
import { wecom, dingtalk, dingDestination, type stream } from '../chatApps/stream.js'
import { feishu, Frame } from '../chatApps/feishu.js'

function harness(botOverrides: Partial<Channel['bot']> = {}) {
  const events: Incoming[] = []
  const wire: unknown[] = []
  const abort = new AbortController()
  let notifyFn: ((text: string) => Promise<void>) | undefined
  const channel: Channel = {
    bot: { id: 'bot1', secret: 'test-only', sender: 'owner', ...botOverrides },
    signal: abort.signal,
    state: () => {},
    notify: (fn) => {
      notifyFn = fn
    },
    cursor: async () => {},
    deliver: async (m) => {
      events.push(m)
    },
  }
  const ws = { readyState: 1, send: (x: unknown) => wire.push(x) } as unknown as WebSocket
  let handler!: ReturnType<Parameters<typeof stream>[3]>
  const connect: typeof stream = async (_c, _url, _domain, create) => {
    handler = create(() => {})
    handler.open?.(ws)
  }
  const receive = (msg: object) =>
    handler.message(ws, Buffer.isBuffer(msg) ? msg : Buffer.from(JSON.stringify(msg)))
  return { channel, events, abort, wire, connect, receive, getNotify: () => notifyFn }
}
test('WeChat: ignore room and bot echoes, return the context token only to the canonical DM', async (t) => {
  const { channel, abort, events } = harness()
  let reply: any
  const dm = {
    seq: 'm1',
    from_user_id: 'owner@im.wechat',
    context_token: 'private-path',
    item_list: [{ type: 1, text_item: { text: 'hello' } }],
  }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/getupdates'))
      return Response.json({
        msgs: [{ ...dm, room_id: 'room' }, { ...dm, from_user_id: 'bot@im.bot' }, dm],
        get_updates_buf: 'next',
      })
    reply = JSON.parse(String(init.body)).msg
    return Response.json({ ret: 0 })
  })
  channel.cursor = async (v) => {
    assert.equal(v, 'next')
    abort.abort()
  }
  await wechat(channel)
  assert.deepEqual(
    events.map((e) => [e.id, e.sender, e.text]),
    [['m1', 'owner', 'hello']],
  )
  await events[0]!.reply('done')
  assert.equal(reply.to_user_id, dm.from_user_id)
  assert.equal(reply.context_token, dm.context_token)
  assert.equal(reply.item_list[0].text_item.text, 'done')
})
test('QQ: only C2C; response preserves the passive reply target and shutdown stops SDK', async () => {
  const { channel, abort, events } = harness()
  const calls: unknown[] = []
  const sdk = Object.assign(new EventEmitter(), {
    start: async () => {
      sdk.emit('ready')
      await new Promise<void>((resolve) =>
        channel.signal.addEventListener('abort', () => resolve()),
      )
    },
    stop: () => calls.push('stop'),
    sendText: async (...a: unknown[]) => calls.push(a),
  })
  const running = qq(channel, sdk as unknown as QQBot)
  const replyTarget = { scope: 'c2c', targetId: 'owner', msgId: 'qq-id' }
  const m = { senderId: 'owner', kind: 'c2c', content: 'hello', messageId: 'qq-id', replyTarget }
  sdk.emit('message', {}, { ...m, kind: 'group' })
  sdk.emit('message', {}, m)
  assert.equal(events.length, 1)
  await events[0]!.reply('done')
  abort.abort()
  await running
  assert.deepEqual(calls, [[replyTarget, 'done'], 'stop'])
})
test('WeCom: subscribe then send and await the correlated platform ACK', async () => {
  const { channel, events, connect, wire, receive } = harness()
  await wecom(channel, connect)
  const sub = JSON.parse(String(wire[0]))
  assert.equal(sub.cmd, 'aibot_subscribe')
  receive({ headers: sub.headers, errcode: 0 })
  receive({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'event' },
    body: { from: { userid: 'owner' }, chattype: 'single', msgid: 'wc1', text: { content: 'hi' } },
  })
  assert.equal(events[0]!.sender, 'owner')
  const pending = events[0]!.reply('done')
  const out = JSON.parse(String(wire[1]))
  assert.equal(out.body.chatid, 'owner')
  assert.equal(out.body.markdown.content, 'done')
  receive({ headers: out.headers, errcode: 0 })
  await pending
  const failed = events[0]!.reply('retry')
  receive({ headers: JSON.parse(String(wire[2])).headers, errcode: 40001 })
  await assert.rejects(failed)
})
test('WeCom: only the original callback owns its stream and all updates wait for ACKs', async () => {
  const { channel, connect, events, wire, receive } = harness()
  await wecom(channel, connect)
  receive({ headers: JSON.parse(String(wire[0])).headers, errcode: 0 })
  const headers = { req_id: 'owner-callback' }
  receive({
    cmd: 'aibot_msg_callback', headers,
    body: { from: { userid: 'owner' }, chattype: 'group', chatid: 'group', msgid: '1', text: { content: 'hi' } },
  })
  const stream = events[0]!.stream!
  const writing = stream('第', false)
  const first = JSON.parse(String(wire[1]))
  assert.deepEqual(first.headers, headers)
  assert.equal(first.cmd, 'aibot_respond_msg')
  assert.equal(first.body.msgtype, 'stream')
  assert.ok(first.body.stream.id)
  assert.equal(first.body.stream.finish, false)
  await assert.rejects(stream('并发', false))
  receive({ headers, errcode: 0 })
  await writing
  const finishing = stream('第一次', true)
  const last = JSON.parse(String(wire[2]))
  assert.deepEqual(last.headers, headers)
  assert.deepEqual(last.body.stream, { id: first.body.stream.id, content: '第一次', finish: true })
  receive({ headers, errcode: 40001 })
  await assert.rejects(finishing)
})
test('DingTalk: accept callback, ack message ID, never send to arbitrary callback hosts or groups without mention', async (t) => {
  const { channel, events, connect, wire, receive } = harness()
  const dest = 'https://oapi.dingtalk.com/robot/sendBySession?session=test'
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/open'))
      return Response.json({ ticket: 'sample', endpoint: 'wss://gateway.dingtalk.com/connect' })
    assert.equal(url, dest)
    assert.equal(JSON.parse(String(init.body)).text.content, 'done')
    return Response.json({ errcode: 0 })
  })
  await dingtalk(channel, connect)
  const frame = {
    type: 'CALLBACK',
    headers: { topic: '/v1.0/im/bot/messages/get', messageId: 'a' },
  }
  const b = { msgId: 'dd1', senderId: 'owner', sessionWebhook: dest, text: { content: 'hi' } }
  receive({
    ...frame,
    data: JSON.stringify({ ...b, conversationType: '2', conversationId: 'group' }),
  })
  receive({ ...frame, data: JSON.stringify({ ...b, conversationType: '1' }) })
  assert.equal(JSON.parse(String(wire[1])).headers.messageId, 'a')
  assert.equal(events.length, 1)
  await events[0]!.reply('done')
  assert.throws(() => dingDestination('https://unrelated.example/robot/sendBySession'))
  assert.throws(() => dingDestination('https://oapi.dingtalk.com/other'))
})
test('Feishu: PBBP2 delivery filters cross-app events, bot authors and unrelated mentions; replies by message ID', async (t) => {
  const { channel, events, connect, wire, receive } = harness()
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/internal'))
      return Response.json({ code: 0, tenant_access_token: 'test-token' })
    if (url.endsWith('/info/')) return Response.json({ bot: { open_id: 'robot' } })
    if (url.endsWith('/endpoint'))
      return Response.json({ code: 0, data: { URL: 'wss://msg.feishu.cn/socket?service_id=1' } })
    assert.ok(url.endsWith('/messages/fs1/reply'))
    assert.equal(JSON.parse(JSON.parse(String(init.body)).content).text, 'done')
    return Response.json({ code: 0 })
  })
  await feishu(channel, connect)
  function event(app: string, sender: string, mention: string) {
    const payload = Buffer.from(
      JSON.stringify({
        header: { event_type: 'im.message.receive_v1', app_id: app },
        event: {
          sender: { sender_type: sender, sender_id: { open_id: 'owner' } },
          message: {
            message_id: 'fs1',
            message_type: 'text',
            chat_type: 'group',
            chat_id: 'room',
            mentions: [{ id: { open_id: mention } }],
            content: JSON.stringify({ text: '@_user_1 hello' }),
          },
        },
      }),
    )
    receive(
      Buffer.from(
        Frame.encode({
          seq: 1,
          log: 2,
          service: 1,
          method: 1,
          headers: [{ key: 'type', value: 'event' }],
          payload,
        }).finish(),
      ),
    )
  }
  event('another', 'user', 'robot')
  event('bot1', 'app', 'robot')
  event('bot1', 'user', 'other')
  event('bot1', 'user', 'robot')
  assert.equal(wire.length, 4)
  assert.deepEqual(
    events.map((m) => [m.sender, m.group, m.text]),
    [['owner', 'room', 'hello']],
  )
  await events[0]!.reply('done')
})

test('all 5 transports bind c.notify strictly to private DM target and never group', async (t) => {
  // 1. WeChat DM notify
  {
    const { channel, abort, getNotify } = harness({ dmToken: 'dm-ctx' })
    const posted: any[] = []
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/getupdates')) {
        abort.abort()
        return Response.json({ msgs: [] })
      }
      posted.push(JSON.parse(String(init.body)).msg)
      return Response.json({ ret: 0 })
    })
    await wechat(channel)
    await getNotify()!('wechat-dm')
    assert.equal(posted[0].to_user_id, 'owner@im.wechat')
    assert.equal(posted[0].context_token, 'dm-ctx')
  }

  // 2. QQ C2C DM notify
  {
    const { channel, abort, getNotify } = harness()
    const calls: unknown[] = []
    const sdk = Object.assign(new EventEmitter(), {
      start: async () => {
        sdk.emit('ready')
        await new Promise<void>((resolve) =>
          channel.signal.addEventListener('abort', () => resolve()),
        )
      },
      stop: () => {},
      sendText: async (...a: unknown[]) => calls.push(a),
    })
    const running = qq(channel, sdk as unknown as QQBot)
    await getNotify()!('qq-dm')
    abort.abort()
    await running
    assert.deepEqual(calls, [[{ scope: 'c2c', targetId: 'owner' }, 'qq-dm']])
  }

  // 3. WeCom chat_type: 1 DM markdown notify
  {
    const { channel, connect, wire, receive, getNotify } = harness()
    await wecom(channel, connect)
    const sub = JSON.parse(String(wire[0]))
    receive({ headers: sub.headers, errcode: 0 })
    const pending = getNotify()!('wecom-dm')
    const out = JSON.parse(String(wire[1]))
    assert.equal(out.body.chatid, 'owner')
    assert.equal(out.body.chat_type, 1)
    assert.equal(out.body.markdown.content, 'wecom-dm')
    receive({ headers: out.headers, errcode: 0 })
    await pending
  }

  // 4. Feishu open_id DM notify
  {
    const { channel, connect, getNotify } = harness()
    const urls: string[] = []
    const payloads: any[] = []
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/internal'))
        return Response.json({ code: 0, tenant_access_token: 'test-token' })
      if (url.endsWith('/info/')) return Response.json({ bot: { open_id: 'robot' } })
      if (url.endsWith('/endpoint'))
        return Response.json({ code: 0, data: { URL: 'wss://msg.feishu.cn/socket?service_id=1' } })
      urls.push(url)
      payloads.push(JSON.parse(String(init.body)))
      return Response.json({ code: 0 })
    })
    await feishu(channel, connect)
    await getNotify()!('feishu-dm')
    assert.ok(urls[0]!.endsWith('/open-apis/im/v1/messages?receive_id_type=open_id'))
    assert.equal(payloads[0].receive_id, 'owner')
  }

  // 5. DingTalk private sessionWebhook DM notify
  {
    const dest = 'https://oapi.dingtalk.com/robot/sendBySession?session=dm-only'
    const { channel, connect, getNotify } = harness({ dmToken: dest })
    const posted: Array<{ url: string; body: any }> = []
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/open'))
        return Response.json({ ticket: 'sample', endpoint: 'wss://gateway.dingtalk.com/connect' })
      posted.push({ url, body: JSON.parse(String(init.body)) })
      return Response.json({ errcode: 0 })
    })
    await dingtalk(channel, connect)
    await getNotify()!('ding-dm')
    assert.equal(posted[0]!.url, dest)
    assert.equal(posted[0]!.body.text.content, 'ding-dm')
  }
})
