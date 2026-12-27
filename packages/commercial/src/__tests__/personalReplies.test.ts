import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { QQBot } from '@tencent-connect/qqbot-nodejs'
import { qq, wechat } from '../chatApps/personal.js'
import type { Channel, Incoming } from '../chatApps/protocol.js'

function harness(deliver: Channel['deliver']) {
  const abort = new AbortController()
  const channel: Channel = {
    bot: { id: 'test', secret: 'unused', sender: 'owner' },
    signal: abort.signal,
    state: () => {},
    notify: () => {},
    cursor: async () => abort.abort(),
    deliver,
  }
  return { channel, abort }
}

async function qqInbox() {
  const incoming: Incoming[] = []
  const { channel, abort } = harness(async (m) => {
    incoming.push(m)
  })
  const posts: Record<string, unknown>[] = []
  const target = { scope: 'c2c', targetId: 'owner', msgId: 'inbound' }
  const sent: string[] = []
  let typing = 0
  const sdk = Object.assign(new EventEmitter(), {
    start: async () => {
      sdk.emit('ready')
      await new Promise<void>((resolve) =>
        channel.signal.addEventListener('abort', () => resolve()),
      )
    },
    stop: () => {},
    sendTyping: async (to: unknown) => {
      assert.deepEqual(to, target)
      typing++
    },
    sendText: async (to: unknown, text: string) => {
      assert.deepEqual(to, target)
      sent.push(text)
    },
    api: {
      post: async (path: string, body: Record<string, unknown>): Promise<object> => {
        assert.equal(path, '/v2/users/owner/stream_messages')
        posts.push(body)
        return { id: 'ack' }
      },
    },
  })
  const running = qq(channel, sdk as unknown as QQBot)
  const msg = {
    senderId: 'owner',
    kind: 'c2c',
    content: 'hi',
    messageId: target.msgId,
    replyTarget: target,
  }
  sdk.emit('message', {}, { ...msg, replyTarget: { ...target, targetId: 'another' } })
  sdk.emit('message', {}, msg)
  assert.equal(incoming.length, 1)
  return {
    event: incoming[0]!,
    posts,
    sent,
    api: sdk.api,
    countTyping: () => typing,
    stop: async () => {
      abort.abort()
      await running
    },
  }
}

test('QQ C2C uses one passive stream with monotone frames and a real final ACK, not separate replies', async (t) => {
  const { event, posts, sent, stop, countTyping } = await qqInbox()
  t.after(stop)
  assert.equal(posts.length, 0)
  await event.typing!(true)
  await event.typing!(false)
  assert.equal(countTyping(), 1)
  await event.stream!('你好', false)
  await event.stream!('你好呀', false)
  await event.stream!('你好呀', true)
  assert.deepEqual(
    posts.map((p) => [p.index, p.input_state, p.content_raw, p.stream_msg_id]),
    [
      [0, 1, '你好', undefined],
      [1, 1, '你好呀', 'ack'],
      [2, 10, '你好呀', 'ack'],
    ],
  )
  assert.ok(Number.isInteger(posts[0]!.msg_seq))
  assert.ok(
    posts.every(
      (p) =>
        p.content_type === 'text' &&
        p.input_mode === 'replace' &&
        p.msg_id === 'inbound' &&
        p.msg_seq === posts[0]!.msg_seq,
    ),
  )
  assert.deepEqual(sent, [])
})

test('QQ finishes the acknowledged stream after a failed intermediate edit', async (t) => {
  const { event, api, posts, sent, stop } = await qqInbox()
  t.after(stop)
  await event.stream!('a', false)
  const post = api.post
  api.post = async () => {
    throw new Error('temporary failure')
  }
  await assert.rejects(event.stream!('ab', false))
  api.post = post
  await event.stream!('abc', true)
  assert.equal(posts[1]!.stream_msg_id, 'ack')
  assert.equal(posts[1]!.input_state, 10)
  assert.equal(posts[1]!.index, 2)
  assert.deepEqual(sent, [])
})

test('QQ rejects a rewritten prefix after closing the old stream, leaving the hub one fallback', async (t) => {
  const { event, posts, sent, stop } = await qqInbox()
  t.after(stop)
  await event.stream!('草稿', false)
  await assert.rejects(event.stream!('正文', true))
  assert.equal(posts.length, 2)
  assert.equal(posts[1]!.input_state, 10)
  assert.ok(String(posts[1]!.content_raw).startsWith('草稿'))
  assert.deepEqual(sent, [])
  await event.reply('正文')
  assert.deepEqual(sent, ['正文'])
})

test('QQ missing ACK, denied permission and stopped bindings leave no trailing retries', async () => {
  for (const ack of [{}, { code: 50002 }, { id: 'invalid', err_code: 40034127 }]) {
    const { event, api, sent, stop } = await qqInbox()
    let attempts = 0
    api.post = async () => {
      attempts++
      return ack
    }
    try {
      await assert.rejects(event.stream!('a', false))
      await assert.rejects(event.stream!('ab', true))
      assert.equal(attempts, 1)
      assert.deepEqual(sent, [])
    } finally {
      await stop()
    }
  }
  const { event, posts, stop } = await qqInbox()
  await stop()
  await assert.rejects(event.stream!('a', false))
  assert.deepEqual(posts, [])
})

test('WeChat typing is lazy and scoped to the inbound DM; cancellation reuses that one ticket', async (t) => {
  const calls: string[] = []
  const { channel } = harness(async (event) => {
    assert.equal(event.stream, undefined)
    assert.deepEqual(calls, [])
    await event.typing!(true)
    await event.typing!(true)
    await event.typing!(false)
    await event.reply('答案')
  })
  channel.bot.dmToken = 'unrelated-notification-route'
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/getupdates'))
      return Response.json({
        msgs: [{ seq: 1, from_user_id: 'owner@im.wechat', context_token: 'incoming' }],
        get_updates_buf: 'next',
      })
    if (url.endsWith('/sendmessage')) {
      calls.push(body.msg.item_list[0].text_item.text)
      return Response.json({ ret: 0 })
    }
    assert.equal(body.ilink_user_id, 'owner@im.wechat')
    if (url.endsWith('/getconfig')) {
      assert.equal(body.context_token, 'incoming')
      calls.push('config')
      return Response.json({ typing_ticket: 'one-turn' })
    }
    assert.ok(url.endsWith('/sendtyping'))
    assert.equal(body.typing_ticket, 'one-turn')
    calls.push(String(body.status))
    return Response.json({ ret: 0 })
  })
  await wechat(channel)
  assert.deepEqual(calls, ['config', '1', '1', '2', '答案'])
})
