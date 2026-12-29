import { strict as assert } from 'node:assert'
import { createCipheriv } from 'node:crypto'
import { test } from 'node:test'
import type { WebSocket } from 'ws'
import {
  type Channel,
  type Incoming,
  MediaTooLarge,
  type OutboundMedia,
} from '../chatApps/protocol.js'
import { type stream, wecom } from '../chatApps/stream.js'
import { sendWecomMedia, wecomInbound } from '../chatApps/wecomMedia.js'
import { downloadWecomMedia } from '../chatApps/mediaDownload.js'

const key = Buffer.alloc(32, 7)
const source = {
  url: 'https://work.weixin.qq.com/media?sample=private-url',
  aeskey: key.toString('base64').replace(/=$/, ''),
}
const resolver = { resolve4: async () => ['8.8.8.8'], resolve6: async () => [] }
function encrypted(input: Buffer, valid = true) {
  const pad = 32 - (input.length % 32)
  const cipher = createCipheriv('aes-256-cbc', key, key.subarray(0, 16))
  cipher.setAutoPadding(false)
  return new Uint8Array(
    Buffer.concat([
      cipher.update(input),
      cipher.update(Buffer.alloc(pad, valid ? pad : 0)),
      cipher.final(),
    ]),
  )
}
test('WeCom: HTTPS pinned GET; per-file decryption, full padding block, encoded filename and exact byte limit', async () => {
  const signal = new AbortController().signal
  const content = Buffer.alloc(32, 1)
  const deps = {
    resolver,
    async fetchImpl(input: string, init: Record<string, unknown>) {
      assert.equal(input, source.url)
      assert.equal(init.method, 'GET')
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers, undefined)
      assert.ok(init.dispatcher)
      return new Response(encrypted(content), {
        headers: { 'content-disposition': "attachment;filename*=UTF-8''%E5%9B%BE.pdf" },
      })
    },
  }
  assert.deepEqual(await downloadWecomMedia(source, signal, 32, deps), {
    content,
    filename: '图.pdf',
  })
  await assert.rejects(downloadWecomMedia(source, signal, 31, deps), RangeError)
  await assert.rejects(
    downloadWecomMedia(source, signal, 31, {
      resolver,
      fetchImpl: async () => new Response(encrypted(Buffer.alloc(10, 1), false)),
    }),
    /Invalid WeCom/,
  )
  await assert.rejects(
    downloadWecomMedia(source, signal, 10, {
      resolver,
      fetchImpl: async () => new Response(encrypted(Buffer.alloc(11, 1))),
    }),
    RangeError,
  )
})

test('WeCom: reject malformed origin, private destination, missing key, redirects and revocation', async () => {
  const abort = new AbortController()
  let requests = 0
  const deps = {
    resolver,
    async fetchImpl() {
      requests++
      return new Response(null, { status: 302 })
    },
  }
  for (const url of [
    'http://work.weixin.qq.com/a',
    'https://weixin.qq.com.unrelated.example',
    'https://u@work.weixin.qq.com/',
    'not/a/url',
  ])
    await assert.rejects(downloadWecomMedia({ ...source, url }, abort.signal, 100, deps))
  await assert.rejects(downloadWecomMedia({ ...source, aeskey: '' }, abort.signal, 100, deps))
  await assert.rejects(
    downloadWecomMedia(source, abort.signal, 100, {
      ...deps,
      resolver: { ...resolver, resolve4: async () => ['8.8.8.8', '127.0.0.1'] },
    }),
  )
  assert.equal(requests, 0)
  await assert.rejects(downloadWecomMedia(source, abort.signal, 100, deps))
  abort.abort()
  await assert.rejects(downloadWecomMedia(source, abort.signal, 100, deps))
  assert.equal(requests, 1)
})

test('WeCom: mixed caption, images, voice transcript, quoted documents and video use delayed retrieval only', async () => {
  const binding = new AbortController()
  const signal = new AbortController().signal
  const image = { msgtype: 'image', image: source }
  const text = (content: string) => ({ msgtype: 'text', text: { content } })
  const message = {
    msgtype: 'mixed',
    mixed: { msg_item: [text('看看'), image, text('对比'), image] },
    quote: {
      msgtype: 'mixed',
      mixed: {
        msg_item: [
          text('旧版'),
          image,
          { msgtype: 'file', file: { ...source, url: `${source.url}f` } },
          { msgtype: 'video', video: { ...source, url: `${source.url}v` } },
        ],
      },
    },
  }
  let calls = 0
  const parsed = wecomInbound(message, binding.signal, async (item, stop, limit) => {
    calls++
    assert.equal(item.aeskey, source.aeskey)
    assert.equal(stop.aborted, false)
    if (limit < 8) throw new RangeError()
    return { content: Buffer.alloc(8), filename: '照片.png' }
  })
  assert.equal(calls, 0)
  assert.equal(parsed.text, '看看\n对比')
  assert.equal(parsed.quote, '旧版')
  assert.deepEqual(
    parsed.media?.map((m) => m.kind),
    ['image', 'file', 'video'],
  )
  assert.ok(!JSON.stringify(parsed).includes('private-url'))
  assert.ok(!JSON.stringify(parsed).includes(source.aeskey))
  const [first, second, third] = parsed.media!
  assert.equal((await first!.download(signal, 8)).length, 8)
  assert.equal(first!.filename, '照片.png')
  await assert.rejects(second!.download(signal, 1), MediaTooLarge)
  binding.abort()
  await assert.rejects(third!.download(signal, 8))
  assert.equal(calls, 2)
  const voice = wecomInbound({ msgtype: 'voice', voice: { content: '/ping' } }, signal)
  assert.deepEqual(voice, { text: '[语音转写] /ping' })
  const many = Array.from({ length: 12 }, (_, i) => ({
    msgtype: 'image',
    image: { ...source, url: source.url + i },
  }))
  assert.equal(
    wecomInbound({ msgtype: 'mixed', mixed: { msg_item: many } }, signal).media?.length,
    6,
  )
})

const file: OutboundMedia = {
  kind: 'image',
  filename: '结果.png',
  mimeType: 'image/png',
  content: Buffer.alloc(512 * 1024 + 5, 9),
}
test('WeCom: a streamed group response and final media share the callback; chunks wait on independent ACKs', async () => {
  const signal = new AbortController().signal
  const events: Incoming[] = []
  const channel: Channel = {
    signal,
    bot: { id: 'robot', secret: 'test-only' },
    state: () => {},
    notify: () => {},
    cursor: async () => {},
    deliver: async (m) => {
      events.push(m)
    },
  }
  type Frame = { cmd: string; headers: { req_id: string }; body: Record<string, unknown> }
  const wire: Frame[] = []
  const ws = {
    readyState: 1,
    send(raw: string) {
      wire.push(JSON.parse(raw))
    },
  } as unknown as WebSocket
  let handler!: ReturnType<Parameters<typeof stream>[3]>
  await wecom(channel, async (_c, _url, _domain, create) => {
    handler = create(() => {})
    handler.open!(ws)
  })
  const receive = (frame: object) => handler.message(ws, Buffer.from(JSON.stringify(frame)))
  async function ack(body?: object, errcode = 0) {
    receive({ headers: wire.at(-1)!.headers, errcode, body })
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  await ack()
  const callback = {
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'original' },
    body: {
      msgid: '1',
      aibotid: 'robot',
      from: { userid: 'owner' },
      chattype: 'group',
      chatid: 'room',
      msgtype: 'mixed',
      mixed: { msg_item: [{ msgtype: 'image', image: source }] },
    },
  }
  receive({ ...callback, body: { ...callback.body, aibotid: 'another' } })
  receive({ ...callback, body: { ...callback.body, chatid: '' } })
  receive(callback)
  assert.equal(events.length, 1)
  assert.equal(events[0]!.group, 'room')
  assert.equal(events[0]!.media?.[0]?.kind, 'image')
  const streamed = events[0]!.stream!('完成', true)
  await ack()
  await streamed
  const sent = events[0]!.sendMedia!(file, signal)
  assert.deepEqual(wire[2]!.body, {
    type: 'image',
    filename: file.filename,
    total_size: file.content.length,
    total_chunks: 2,
  })
  await ack({ upload_id: 'upload' })
  assert.equal(wire[3]!.body.upload_id, 'upload')
  assert.equal(wire[3]!.body.chunk_index, 0)
  assert.equal(Buffer.from(String(wire[3]!.body.base64_data), 'base64').length, 512 * 1024)
  await ack()
  assert.equal(wire[4]!.body.chunk_index, 1)
  assert.deepEqual(
    Buffer.from(String(wire[4]!.body.base64_data), 'base64'),
    file.content.subarray(-5),
  )
  await ack()
  assert.deepEqual(wire[5]!.body, { upload_id: 'upload' })
  await ack({ media_id: 'media', type: 'image' })
  assert.deepEqual(
    wire.map((f) => f.cmd),
    [
      'aibot_subscribe',
      'aibot_respond_msg',
      'aibot_upload_media_init',
      'aibot_upload_media_chunk',
      'aibot_upload_media_chunk',
      'aibot_upload_media_finish',
      'aibot_send_msg',
    ],
  )
  assert.equal(new Set(wire.slice(2, 7).map((f) => f.headers.req_id)).size, 5)
  assert.notEqual(wire[6]!.headers.req_id, callback.headers.req_id)
  assert.deepEqual(wire[6]!.body, {
    chatid: 'room',
    chat_type: 2,
    msgtype: 'image',
    image: { media_id: 'media' },
  })
  receive({ ...callback, errcode: 0 })
  receive({ ...callback, cmd: 'aibot_event_callback', errcode: 0 })
  assert.equal(events.length, 1)
  const rejected = assert.rejects(sent)
  await ack({}, 40001)
  await rejected
  assert.equal(wire.length, 7)
  const stop = new AbortController()
  const cancelled = events[0]!.sendMedia!(file, stop.signal)
  stop.abort()
  await assert.rejects(cancelled)
  await ack({ upload_id: 'no-more' })
  assert.equal(wire.length, 8)
})

test('WeCom: media timeout during open stream never locks subsequent media or final stream finish', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: Incoming[] = []
  const signal = new AbortController().signal
  const channel: Channel = {
    bot: { id: 'robot', secret: 'secret', sender: 'owner' },
    signal,
    cursor: async () => {},
    state: () => {},
    notify: () => {},
    deliver: async (event) => {
      events.push(event)
    },
  }
  type Frame = { cmd: string; headers: { req_id: string }; body: Record<string, unknown> }
  const wire: Frame[] = []
  const ws = {
    readyState: 1,
    send(raw: string) {
      wire.push(JSON.parse(raw))
    },
  } as unknown as WebSocket
  let handler!: ReturnType<Parameters<typeof stream>[3]>
  await wecom(channel, async (_c, _url, _domain, create) => {
    handler = create(() => {})
    handler.open!(ws)
  })
  const receive = (frame: object) => handler.message(ws, Buffer.from(JSON.stringify(frame)))
  const ack = async (body?: object, errcode = 0) => {
    receive({ headers: wire.at(-1)!.headers, errcode, body })
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  await ack()
  receive({
    cmd: 'aibot_msg_callback',
    headers: { req_id: 'cb-stream' },
    body: {
      msgid: 'm1',
      aibotid: 'robot',
      from: { userid: 'owner' },
      chattype: 'single',
      msgtype: 'text',
      text: { content: '生成两份报告' },
    },
  })
  const ev = events[0]!
  // 1. Open stream card (finish: false) on callback req_id
  const openStream = ev.stream!('正在处理…', false)
  assert.equal(wire.at(-1)!.cmd, 'aibot_respond_msg')
  assert.equal(wire.at(-1)!.headers.req_id, 'cb-stream')
  await ack()
  await openStream

  // 2. First attachment uploads and sends via aibot_send_msg, then times out after 5s
  const small: OutboundMedia = {
    kind: 'file',
    filename: 'a.txt',
    mimeType: 'text/plain',
    content: Buffer.from('hello'),
  }
  const first = ev.sendMedia!(small, signal)
  await ack({ upload_id: 'u1' })
  await ack()
  await ack({ media_id: 'm1', type: 'file' })
  assert.equal(wire.at(-1)!.cmd, 'aibot_send_msg')
  assert.notEqual(wire.at(-1)!.headers.req_id, 'cb-stream')
  const firstRejected = assert.rejects(first, /timeout/)
  t.mock.timers.tick(5000)
  await firstRejected

  // 3. Second attachment still succeeds with its own fresh req_id
  const second = ev.sendMedia!({ ...small, filename: 'b.txt' }, signal)
  await ack({ upload_id: 'u2' })
  await ack()
  await ack({ media_id: 'm2', type: 'file' })
  assert.equal(wire.at(-1)!.cmd, 'aibot_send_msg')
  assert.notEqual(wire.at(-1)!.headers.req_id, 'cb-stream')
  await ack()
  await second

  // 4. Final stream card cleanly closes on the original callback req_id
  const closeStream = ev.stream!('已完成两份报告', true)
  assert.equal(wire.at(-1)!.cmd, 'aibot_respond_msg')
  assert.equal(wire.at(-1)!.headers.req_id, 'cb-stream')
  await ack()
  await closeStream
})

test('WeCom: preserve files instead of mislabeling unsupported formats; enforce size and finish receipts', async () => {
  const signal = new AbortController().signal
  for (const [kind, filename, type] of [
    ['image', 'x.webp', 'file'],
    ['image', 'x.GIF', 'image'],
    ['video', 'x.mp4', 'video'],
    ['video', 'x.mov', 'file'],
    ['voice', 'x.amr', 'voice'],
    ['voice', 'x.mp3', 'file'],
  ] as const) {
    const sent: object[] = []
    await sendWecomMedia(
      { ...file, kind, filename, content: Buffer.alloc(5) },
      signal,
      async (cmd, body) => {
        sent.push(body)
        if (cmd === 'aibot_upload_media_init') return { upload_id: 'u' }
        if (cmd === 'aibot_upload_media_finish') return { media_id: 'm' }
        return {}
      },
    )
    assert.deepEqual(sent[0], { type, filename, total_size: 5, total_chunks: 1 })
    assert.deepEqual(sent[3], { msgtype: type, [type]: { media_id: 'm' } })
  }
  let count = 0
  const request = async () => {
    count++
    return { upload_id: 'u' }
  }
  await assert.rejects(sendWecomMedia({ ...file, content: Buffer.alloc(4) }, signal, request))
  await assert.rejects(
    sendWecomMedia({ ...file, content: Buffer.alloc(20 * 1024 ** 2 + 1) }, signal, request),
    MediaTooLarge,
  )
  assert.equal(count, 0)
  await assert.rejects(sendWecomMedia({ ...file, content: Buffer.alloc(5) }, signal, request))
  assert.equal(count, 3)
})
