import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import type { WebSocket } from 'ws'
import { Frame, feishu } from '../chatApps/feishu.js'
import { feishuInbound } from '../chatApps/feishuContent.js'
import { feishuSender } from '../chatApps/feishuReply.js'
import {
  type Channel,
  type Incoming,
  MediaTooLarge,
  type OutboundMedia,
} from '../chatApps/protocol.js'

const api = 'https://open.feishu.cn/open-apis/im/v1'
const bot = { id: 'cli_bot', sender: 'owner', secret: 'test-only' }
const controller = () => new AbortController()
const auth = () => Response.json({ code: 0, tenant_access_token: 'fixture', expire: 7200 })

async function inbox(t: TestContext) {
  const abort = controller()
  const events: Incoming[] = []
  const paths: string[] = []
  const channel: Channel = {
    bot,
    signal: abort.signal,
    state() {},
    notify() {},
    cursor: async () => {},
    deliver: async (m) => {
      events.push(m)
    },
  }
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/internal')) return auth()
    if (url.endsWith('/info/')) return Response.json({ bot: { open_id: 'own-id' } })
    if (url.endsWith('/endpoint'))
      return Response.json({ code: 0, data: { URL: 'wss://msg.feishu.cn/socket?service_id=1' } })
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture')
    assert.equal(init.redirect, 'error')
    assert.equal(init.method, 'GET')
    assert.ok(url.startsWith(`${api}/messages/`))
    paths.push(url.slice(api.length))
    return new Response('example', { headers: { 'Content-Type': 'image/png' } })
  })
  const ws = { send() {} } as unknown as WebSocket
  let emit!: (type: string, data: unknown, extra?: object) => void
  await feishu(channel, async (_c, _url, _domain, make) => {
    const handler = make(() => {})
    handler.open?.(ws)
    emit = (message_type, data, extra = {}) => {
      const payload = Buffer.from(
        JSON.stringify({
          header: { event_type: 'im.message.receive_v1', app_id: bot.id },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: bot.sender } },
            message: {
              message_id: `msg_${events.length}`,
              chat_id: 'room',
              chat_type: 'p2p',
              message_type,
              content: JSON.stringify(data),
              ...extra,
            },
          },
        }),
      )
      const mid = Math.floor(payload.length / 2)
      for (const seq of [1, 0]) {
        const headers = [
          { key: 'type', value: 'event' },
          { key: 'message_id', value: 'fragment' },
          { key: 'sum', value: '2' },
          { key: 'seq', value: String(seq) },
        ]
        const chunk = seq ? payload.subarray(mid) : payload.subarray(0, mid)
        handler.message(
          ws,
          Buffer.from(Frame.encode({ method: 1, headers, payload: chunk }).finish()),
        )
      }
    }
  })
  return { abort, events, paths, emit }
}

test('Feishu callback: mixed post keeps caption order, binds each resource to this message and downloads only when requested', async (t) => {
  const { events, paths, emit, abort } = await inbox(t)
  const data = {
    title: '图表',
    content: [
      [
        { tag: 'at', user_id: '@_user_1' },
        { tag: 'text', text: '比较' },
        { tag: 'a', text: '两图', href: 'https://example.org/' },
      ],
      [
        { tag: 'img', image_key: 'img_a' },
        { tag: 'img', image_key: 'img_b' },
        { tag: 'img', image_key: 'img_a' },
      ],
      [{ tag: 'media', file_key: 'file_c', image_key: 'cover' }],
    ],
  }
  emit('post', data, { chat_type: 'group' })
  emit('post', data, { message_id: '..' })
  emit(
    'post',
    { zh_cn: data, en_us: data },
    { chat_type: 'group', mentions: [{ id: { open_id: 'own-id' } }] },
  )
  assert.equal(events.length, 1)
  const first = events[0]!
  // Preserve the visible title and its destination as text, not as another download.
  assert.equal(first.text, '图表\n比较两图（https://example.org/）')
  assert.equal(first.group, 'room')
  assert.deepEqual(
    first.media?.map((x) => x.kind),
    ['image', 'image', 'video'],
  )
  assert.equal(paths.length, 0)
  for (const file of first.media!)
    assert.equal((await file.download(abort.signal, 100)).toString(), 'example')
  assert.equal(first.media![0]!.mimeType, 'image/png')
  assert.deepEqual(paths, [
    '/messages/msg_0/resources/img_a?type=image',
    '/messages/msg_0/resources/img_b?type=image',
    '/messages/msg_0/resources/file_c?type=file',
  ])
  emit('file', { file_key: 'file_d', file_name: '预算.xlsx' })
  emit('audio', { file_key: 'voice' })
  emit('image', { image_key: 'photo' })
  emit('media', { file_key: 'clip', image_key: 'thumb', file_name: '短片.mp4' })
  assert.deepEqual(
    events.slice(1).map((x) => [x.media?.[0]?.kind, x.media?.[0]?.filename]),
    [
      ['file', '预算.xlsx'],
      ['voice', 'voice.opus'],
      ['image', undefined],
      ['video', '短片.mp4'],
    ],
  )
  emit('post', {
    content: [Array.from({ length: 10 }, (_, n) => ({ tag: 'img', image_key: `file_${n}` }))],
  })
  assert.equal(events.at(-1)?.media?.length, 6)
  abort.abort()
  await assert.rejects(events[1]!.media![0]!.download(controller().signal, 100), {
    name: 'AbortError',
  })
  assert.equal(paths.length, 3)
})

test('Feishu quoted file is fetched lazily at most one level, never crossing chat, sender or app', async (t) => {
  const stop = controller().signal
  const current = {
    chat_id: 'room',
    parent_id: 'parent',
    message_id: 'current',
    message_type: 'text',
    content: '{"text":"看上面"}',
  }
  const load = feishuInbound({ bot, signal: stop }, async () => 'fixture', bot.sender, current)
    .loadQuote!
  const source = {
    message_id: 'parent',
    parent_id: 'older',
    chat_id: 'room',
    msg_type: 'file',
    sender: { sender_type: 'user', id_type: 'open_id', id: 'owner' },
    body: { content: '{"file_key":"origin","file_name":"报告.pdf"}' },
  }
  let item: object = source
  let reads = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    reads++
    assert.equal(init.redirect, 'error')
    if (url === `${api}/messages/parent/resources/origin?type=file`)
      return new Response('pdf bytes')
    assert.equal(url, `${api}/messages/parent?user_id_type=open_id`)
    return Response.json({ code: 0, data: { items: [item] } })
  })
  assert.equal(reads, 0)
  const result = await load(stop)
  assert.equal(result?.media?.[0]?.filename, '报告.pdf')
  assert.equal(reads, 1)
  assert.equal((await result!.media![0]!.download(stop, 32)).toString(), 'pdf bytes')
  assert.equal(reads, 2)
  for (const patch of [
    { message_id: 'other' },
    { deleted: true },
    { chat_id: 'elsewhere' },
    { sender: { ...source.sender, id: 'another' } },
    { sender: { sender_type: 'app', id_type: 'app_id', id: 'foreign' } },
  ]) {
    item = { ...source, ...patch }
    await assert.rejects(load(stop), /quote unavailable/)
  }
  item = {
    ...source,
    sender: { sender_type: 'app', id_type: 'app_id', id: bot.id },
    msg_type: 'text',
    body: { content: '{"text":"上次结论"}' },
  }
  assert.equal((await load(stop))?.text, '上次结论')
})

test('Feishu bounded reads: no arbitrary URL, no redirects, declared and streaming overflows fail, cancelled and empty reads fail', async (t) => {
  const stop = controller().signal
  const read = (key: string, sender = bot.sender) =>
    feishuInbound({ bot, signal: stop }, async () => 'fixture', sender, {
      chat_id: 'room',
      message_id: 'mine',
      message_type: 'image',
      content: { image_key: key },
    }).media![0]!.download(stop, 4)
  let next = new Response('x', {
    status: 302,
    headers: { Location: 'https://example.invalid/other' },
  })
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls++
    assert.equal(init.redirect, 'error')
    assert.equal(url, `${api}/messages/mine/resources/image?type=image`)
    return next
  })
  for (const key of ['..', 'a/b', 'https://example.invalid/a'])
    await assert.rejects(read(key), /identifier/)
  await assert.rejects(read('image', 'other'), /attachment unavailable/)
  assert.equal(calls, 0)
  await assert.rejects(read('image'))
  next = new Response('x', { headers: { 'Content-Length': '9' } })
  await assert.rejects(read('image'), MediaTooLarge)
  let cancelled = false
  next = new Response(
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(4))
        c.enqueue(new Uint8Array(1))
      },
      cancel() {
        cancelled = true
      },
    }),
  )
  await assert.rejects(read('image'), MediaTooLarge)
  assert.ok(cancelled)
  next = new Response(null)
  await assert.rejects(read('image'))
  next = new Response('ok!', { status: 206 })
  await assert.rejects(read('image'))
})

test('Feishu uploads the bytes then replies to the same inbound message; native supported media, ordinary files otherwise', async (t) => {
  const signal = controller().signal
  const reply = feishuSender({ bot, signal }).replyTo('inbound')
  const sent: string[] = []
  const uploaded: string[] = []
  const uuids: string[] = []
  let auths = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error')
    if (url.endsWith('/internal')) {
      auths++
      return auth()
    }
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture')
    if (init.body instanceof FormData) {
      const image = url === `${api}/images`
      if (!image) assert.equal(url, `${api}/files`)
      const field = image ? 'image' : 'file'
      const attachment = init.body.get(field) as Blob
      assert.equal(await attachment.text(), 'data')
      uploaded.push(String(init.body.get(`${field}_type`)))
      return Response.json({ code: 0, data: image ? { image_key: 'i' } : { file_key: 'f' } })
    }
    assert.equal(url, `${api}/messages/inbound/reply`)
    const body = JSON.parse(String(init.body))
    sent.push(body.msg_type)
    uuids.push(body.uuid)
    assert.deepEqual(
      JSON.parse(body.content),
      body.msg_type === 'image' ? { image_key: 'i' } : { file_key: 'f' },
    )
    return Response.json({ code: 0, data: { message_id: 'ack' } })
  })
  const examples: [OutboundMedia['kind'], string][] = [
    ['image', '回执.png'],
    ['file', '发票.pdf'],
    ['voice', '录音.opus'],
    ['video', '视频.mp4'],
    ['voice', '片段.mp3'],
    ['file', '工作表.xlsx'],
    ['image', '回执.png'],
  ]
  for (const [kind, filename] of examples)
    await reply.sendMedia(
      { kind, filename, mimeType: 'application/octet-stream', content: Buffer.from('data') },
      signal,
    )
  assert.equal(auths, 1)
  assert.deepEqual(uploaded, ['message', 'pdf', 'opus', 'mp4', 'stream', 'stream', 'message'])
  assert.deepEqual(sent, ['image', 'file', 'audio', 'media', 'file', 'file', 'image'])
  assert.equal(new Set(uuids).size, 6)
  assert.equal(uuids[0], uuids.at(-1))
})

test('Feishu outbound rejects oversize and permission failures and does not send after cancellation during upload', async (t) => {
  const stop = controller()
  const reply = feishuSender({ bot, signal: stop.signal }).replyTo('incoming')
  const file: OutboundMedia = {
    kind: 'image',
    filename: 'demo.png',
    mimeType: 'image/png',
    content: Buffer.from('x'),
  }
  let uploads = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/internal')) return auth()
    assert.equal(url, `${api}/images`)
    if (++uploads === 1) return Response.json({ code: 234019 })
    stop.abort()
    return Response.json({ code: 0, data: { image_key: 'i' } })
  })
  const signal = controller().signal
  await assert.rejects(
    reply.sendMedia({ ...file, content: Buffer.alloc(10 * 1024 * 1024 + 1) }, signal),
    MediaTooLarge,
  )
  assert.equal(uploads, 0)
  await assert.rejects(reply.sendMedia(file, signal), /request failed/)
  await assert.rejects(reply.sendMedia(file, signal), { name: 'AbortError' })
  assert.equal(uploads, 2)
})
