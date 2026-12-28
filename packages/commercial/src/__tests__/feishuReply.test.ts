import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { WebSocket } from 'ws'
import { Frame, feishu } from '../chatApps/feishu.js'
import { feishuSender } from '../chatApps/feishuReply.js'
import type { Channel, Incoming } from '../chatApps/protocol.js'

const bot = { id: 'bot', secret: 'test-only', sender: 'owner' }
const api = 'https://open.feishu.cn/open-apis/im/v1/messages/'

test('Feishu replies with one shared card and patches only its own reply ID per turn', async (t) => {
  const events: Incoming[] = []
  const channel: Channel = {
    bot,
    signal: new AbortController().signal,
    state: () => {},
    notify: () => {},
    cursor: async () => {},
    deliver: async (m) => {
      events.push(m)
    },
  }
  const calls: string[] = []
  const texts: string[] = []
  let auths = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    if (url.endsWith('/internal')) {
      auths++
      return Response.json({ code: 0, tenant_access_token: 'test', expire: 7200 })
    }
    if (url.endsWith('/info/')) return Response.json({ bot: { open_id: 'robot' } })
    if (url.endsWith('/endpoint'))
      return Response.json({ code: 0, data: { URL: 'wss://msg.feishu.cn/socket?service_id=1' } })
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test')
    assert.ok(url.startsWith(api))
    calls.push(`${init.method} ${url.slice(api.length)}`)
    const body = JSON.parse(String(init.body))
    const card = JSON.parse(body.content)
    const value = card.elements[0].text.content
    assert.deepEqual(card.elements, [{ tag: 'div', text: { tag: 'plain_text', content: value } }])
    assert.equal(card.config.update_multi, true)
    texts.push(value)
    if (init.method === 'POST') {
      assert.equal(body.msg_type, 'interactive')
      return Response.json({ code: 0, data: { message_id: `card/${calls.length}` } })
    }
    assert.deepEqual(Object.keys(body), ['content'])
    return Response.json({ code: 0 })
  })
  await feishu(channel, async (_c, _url, _domain, create) => {
    const ws = { send() {} } as unknown as WebSocket
    const handler = create(() => {})
    handler.open?.(ws)
    for (const id of ['a', 'b']) {
      const payload = Buffer.from(
        JSON.stringify({
          header: { event_type: 'im.message.receive_v1', app_id: bot.id },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
            message: {
              message_id: id,
              message_type: 'text',
              chat_type: 'p2p',
              chat_id: 'dm',
              content: JSON.stringify({ text: 'go' }),
            },
          },
        }),
      )
      const frame = Frame.encode({
        method: 1,
        headers: [{ key: 'type', value: 'event' }],
        payload,
      }).finish()
      handler.message(ws, Buffer.from(frame))
    }
  })
  assert.equal(calls.length, 0)
  const text = '<at id=all></at> "}, {"tag":"action"}'
  await events[0]!.stream!(text, false)
  await events[1]!.stream!('新问题', false)
  await events[0]!.stream!('继续', false)
  await events[0]!.stream!('最终答案', true)
  await events[1]!.stream!('第二条', true)
  assert.equal(auths, 1)
  assert.deepEqual(texts, [`${text}…`, '新问题…', '继续…', '最终答案', '第二条'])
  assert.deepEqual(calls, [
    'POST a/reply',
    'POST b/reply',
    'PATCH card%2F1',
    'PATCH card%2F1',
    'PATCH card%2F2',
  ])
})

test('Feishu rejects unsuccessful PATCH; normal reply can still deliver with fresh credentials', async (t) => {
  let auths = 0
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/internal'))
      return Response.json({ code: 0, tenant_access_token: `test${++auths}`, expire: 7200 })
    const body = JSON.parse(String(init.body))
    calls.push(`${init.method} ${url.slice(api.length)}`)
    if (init.method === 'PATCH') return Response.json({ code: 99991663 })
    if (body.msg_type === 'text') {
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test2')
      assert.equal(JSON.parse(body.content).text, '完整回复')
    }
    return Response.json({ code: 0, data: { message_id: 'card' } })
  })
  const r = feishuSender({ bot, signal: new AbortController().signal }).replyTo('incoming')
  await r.stream('开始', false)
  await assert.rejects(r.stream('完整回复', true), /send failed/)
  await r.reply('完整回复')
  assert.deepEqual(calls, ['POST incoming/reply', 'PATCH card', 'POST incoming/reply'])
})

test('Feishu rejects oversize or unacknowledged cards and stops when detached', async (t) => {
  const abort = new AbortController()
  let auths = 0
  let posts = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/internal')) {
      if (++auths === 2) abort.abort()
      return Response.json({ code: 0, tenant_access_token: 'test', expire: 30 })
    }
    posts++
    return Response.json({ code: 0, data: {} })
  })
  const sender = feishuSender({ bot, signal: abort.signal })
  await assert.rejects(sender.replyTo('a').stream('测'.repeat(10000), false), /too large/)
  await assert.rejects(sender.replyTo('b').stream('开始', false), /missing Feishu reply ID/)
  await assert.rejects(sender.replyTo('c').stream('开始', false), { name: 'AbortError' })
  assert.equal(auths, 2)
  assert.equal(posts, 1)
})
