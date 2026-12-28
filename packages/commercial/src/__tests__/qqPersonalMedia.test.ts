import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { QQBot, type QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs'
import { dispatchEvent } from '@tencent-connect/qqbot-nodejs/protocol'
import { qq } from '../chatApps/personal.js'
import { type Incoming, MediaTooLarge, type OutboundMedia } from '../chatApps/protocol.js'
import { qqMedia } from '../chatApps/qqMedia.js'
import { QqMediaTooLarge, downloadQqMedia } from '../qqbot/mediaIngest.js'

const photo = { content_type: 'image/png', url: '//cdn.qq.com/signed-photo', size: 9 }
const pdf = { content_type: 'application/pdf', url: 'https://cdn.qq.com/doc', filename: '报告.pdf' }
const video = { content_type: 'video/mp4', url: 'https://cdn.qq.com/clip' }
const voice = {
  content_type: 'voice',
  url: '//cdn.qq.com/original',
  filename: '留言.silk',
  voice_wav_url: '//cdn.qq.com/audio',
  asr_refer_text: ' 请处理附件 ',
}
const target = { scope: 'c2c', targetId: 'owner', msgId: 'event1' } as const
const file: OutboundMedia = {
  kind: 'file',
  filename: '报告.pdf',
  mimeType: 'application/pdf',
  content: Buffer.from('body'),
}
const signal = new AbortController().signal

function inbound(extra: object = {}): QQBotInboundMessage {
  const event = dispatchEvent(
    'C2C_MESSAGE_CREATE',
    {
      author: { user_openid: target.targetId },
      id: target.msgId,
      content: '分析这组数据',
      attachments: [photo, pdf, voice],
      message_type: 103,
      msg_elements: [{ msg_idx: 'quoted', content: '上次的视频', attachments: [video, photo] }],
      ...extra,
    },
    'fixture',
  )
  assert.equal(event.action, 'message')
  return { ...event.msg, replyTarget: target }
}

test('QQ receives caption, quote and media using the SDK event. Never carry signed URLs into the visible fields', async (t) => {
  const messages: Incoming[] = []
  const stop = new AbortController()
  const sdk = Object.assign(new EventEmitter(), {
    start: async () => {
      sdk.emit('ready')
      await new Promise<void>((resolve) => stop.signal.addEventListener('abort', () => resolve()))
    },
    stop() {},
  })
  const running = qq(
    {
      bot: { id: 'app', secret: 'fixture', sender: target.targetId },
      signal: stop.signal,
      cursor: async () => {},
      state() {},
      notify() {},
      deliver: async (m) => {
        messages.push(m)
      },
    },
    sdk as unknown as QQBot,
  )
  t.after(async () => {
    stop.abort()
    await running
  })
  const m = inbound()
  sdk.emit('message', {}, { ...m, replyTarget: { ...target, msgId: 'other' } })
  sdk.emit('message', {}, m)
  sdk.emit('message', {}, inbound({ content: undefined, attachments: [pdf], msg_elements: [] }))
  assert.equal(messages.length, 2)
  assert.equal(messages[1]!.text, '')
  assert.equal(messages[1]!.media?.[0]?.filename, '报告.pdf')
  assert.equal(messages[0]!.text, m.content)
  assert.equal(messages[0]!.quote, '上次的视频')
  assert.deepEqual(
    messages[0]!.media?.map((a) => a.kind),
    ['image', 'file', 'voice', 'video'],
  )
  const a = messages[0]!.media![2]!
  assert.equal(a.filename, '留言.wav')
  assert.equal(a.mimeType, 'audio/wav')
  assert.equal(a.voiceText, '请处理附件')
  assert.doesNotMatch(JSON.stringify(messages), /cdn\.qq|fixture|signed-photo/)
})

test('QQ downloads are deferred, use remaining byte budget, prefer WAV, and respect revocation', async () => {
  const stop = new AbortController()
  const reads: unknown[] = []
  const { media } = qqMedia({} as QQBot, inbound(), stop.signal, async (url, opts) => {
    reads.push([url, opts.label, opts.maxBytes])
    return Buffer.from('audio')
  })
  assert.equal(reads.length, 0)
  await assert.rejects(media![0]!.download(signal, 8), MediaTooLarge)
  const unknownSize = qqMedia({} as QQBot, inbound(), signal, async () => {
    throw new QqMediaTooLarge()
  })
  await assert.rejects(unknownSize.media![1]!.download(signal, 8), MediaTooLarge)
  assert.equal(reads.length, 0)
  assert.equal((await media![2]!.download(signal, 123)).toString(), 'audio')
  assert.deepEqual(reads, [['//cdn.qq.com/audio', 'voice', 123]])
  stop.abort()
  await assert.rejects(media![0]!.download(signal, 10), { name: 'AbortError' })
  assert.equal(reads.length, 1)
})

test('QQ cancels a pending pinned resolution and prevents opening a download after detachment', async () => {
  const stop = new AbortController()
  let cancelled = false
  const pending = downloadQqMedia(pdf.url, {
    signal: stop.signal,
    label: 'file',
    maxBytes: 120,
    timeoutMs: 2000,
    resolver: {
      resolve4: () => new Promise<string[]>(() => {}),
      resolve6: async () => [],
      cancel: () => {
        cancelled = true
      },
    },
    fetchImpl: async () => assert.fail('no remote fetch'),
  })
  stop.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(cancelled, true)
})

test('QQ SDK sends exactly one passive media message per upload, with the original C2C id', async (t) => {
  const bot = new QQBot({
    appId: 'fixture',
    appSecret: 'test-only',
    baseUrl: 'https://api.invalid',
    tokenBaseUrl: 'https://token.invalid',
  })
  t.after(() => bot.stop())
  const uploads: Record<string, unknown>[] = []
  const sends: Record<string, unknown>[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.startsWith('https://token.invalid/'))
      return Response.json({ access_token: 'fixture', expires_in: 3600 })
    const body = JSON.parse(String(init.body))
    if (url === 'https://api.invalid/v2/users/owner/files') {
      uploads.push(body)
      return Response.json({ file_info: 'opaque', file_uuid: 'remote', ttl: 0 })
    }
    assert.equal(url, 'https://api.invalid/v2/users/owner/messages')
    sends.push(body)
    return Response.json({ id: 'ack', timestamp: 1 })
  })
  for (const [kind, filename] of [
    ['image', 'a.png'],
    ['video', 'b.mp4'],
    ['voice', 'c.wav'],
    ['file', '报告.pdf'],
    ['voice', 'c.ogg'],
  ] as const) {
    await qqMedia(bot, inbound(), signal).sendMedia({ ...file, kind, filename }, signal)
  }
  assert.deepEqual(
    uploads.map((a) => a.file_type),
    [1, 2, 3, 4, 4],
  )
  assert.ok(
    uploads.every(
      (a) => a.srv_send_msg === false && a.file_data === file.content.toString('base64'),
    ),
  )
  assert.equal(uploads[3]!.file_name, file.filename)
  assert.equal(sends.length, 5)
  for (const m of sends) {
    assert.equal(m.msg_id, 'event1')
    assert.equal(m.msg_type, 7)
    assert.ok(Number.isInteger(m.msg_seq))
    assert.deepEqual(m.media, { file_info: 'opaque' })
  }
})

test('QQ never sends from an expired target, failed upload or lost ACK a second time', async () => {
  for (const failure of ['revoked', 'upload', 'target', 'ack', 'empty']) {
    const stop = new AbortController()
    let uploads = 0
    let sends = 0
    const bot = {
      uploadMedia: async () => {
        uploads++
        if (failure === 'revoked') stop.abort()
        return failure === 'upload' ? {} : { file_info: 'opaque' }
      },
      send: async () => {
        sends++
        return {}
      },
    } as unknown as QQBot
    const m = inbound()
    if (failure === 'target') m.replyTarget = { ...target, targetId: 'other' }
    const call = qqMedia(bot, m, stop.signal)
    await assert.rejects(
      call.sendMedia(failure === 'empty' ? { ...file, content: Buffer.alloc(0) } : file, signal),
    )
    assert.equal(uploads, ['empty', 'target'].includes(failure) ? 0 : 1)
    assert.equal(sends, failure === 'ack' ? 1 : 0)
  }
})
