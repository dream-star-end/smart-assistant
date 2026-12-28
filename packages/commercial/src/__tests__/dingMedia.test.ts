import { strict as assert } from 'node:assert'
import { type TestContext, test } from 'node:test'
import type { WebSocket } from 'ws'
import { dingMedia } from '../chatApps/dingMedia.js'
import { type Incoming, MediaTooLarge, type OutboundMedia } from '../chatApps/protocol.js'
import { dingtalk } from '../chatApps/stream.js'
import { DingTooLarge, readDingFile } from '../chatApps/mediaDownload.js'
import { dingClient } from '../transport/dingMedia.js'

const dm = {
  senderId: 'encrypted',
  senderStaffId: 'staff-1',
  conversationType: '1',
  conversationId: 'private',
}
const group = { ...dm, conversationType: '2', isInAtList: true, conversationId: 'cid+/abc123==' }
const image: OutboundMedia = {
  kind: 'image',
  filename: '猫.png',
  mimeType: 'image/png',
  content: Buffer.from('pic'),
}
const file: OutboundMedia = {
  kind: 'file',
  filename: '报告.PDF',
  mimeType: 'application/pdf',
  content: Buffer.from('pdf'),
}
const cdn = 'http://wukong-test.oss-cn-hangzhou.aliyuncs.com/temporary.file?signature=test'
const resolver = { resolve4: async () => ['1.1.1.1'], resolve6: async () => [] }
const signal = new AbortController().signal

function harness(t: TestContext) {
  const binding = new AbortController()
  const c = { bot: { id: 'robot', secret: 'fake', sender: dm.senderId }, signal: binding.signal }
  const client = dingClient(c.bot)
  let authorizations = 0
  const requests: Array<{ path: string; body: Record<string, any> }> = []
  const uploads: Array<{ type: string | null; name: string }> = []
  const options = {
    abortOnUpload: false,
    uploadError: false,
    ack: { processQueryKey: 'query' } as object,
  }
  t.mock.method(globalThis, 'fetch', async (raw: string, init: RequestInit) => {
    const url = new URL(raw)
    assert.equal(init.redirect, 'error')
    assert.equal(init.signal?.aborted, false)
    if (url.origin === 'https://oapi.dingtalk.com') {
      assert.equal(url.pathname, '/media/upload')
      assert.equal(url.searchParams.get('access_token'), 'test-app-token')
      assert.ok(init.body instanceof FormData)
      const media = init.body.get('media')
      assert.ok(media && typeof media !== 'string' && media.size > 0)
      uploads.push({ type: url.searchParams.get('type'), name: media.name })
      if (options.abortOnUpload) binding.abort()
      if (options.uploadError) throw new Error(raw)
      return Response.json({ media_id: `media-${uploads.length}`, errcode: 0 })
    }
    assert.equal(url.origin, 'https://api.dingtalk.com')
    if (url.pathname === '/v1.0/gateway/connections/open')
      return Response.json({ endpoint: 'wss://gateway.dingtalk.com/connect', ticket: 'ticket' })
    if (url.pathname === '/v1.0/oauth2/accessToken') {
      authorizations++
      return Response.json({ accessToken: 'test-app-token', expireIn: 7200 })
    }
    assert.equal(new Headers(init.headers).get('x-acs-dingtalk-access-token'), 'test-app-token')
    requests.push({ path: url.pathname, body: JSON.parse(String(init.body)) })
    return Response.json(
      url.pathname === '/v1.0/robot/messageFiles/download' ? { downloadUrl: cdn } : options.ack,
    )
  })
  return { c, client, options, binding, requests, uploads, authorizations: () => authorizations }
}

test('DingTalk Stream: mixed text/pictures, file, quoted text, voice and video descriptors stay lazy', async (t) => {
  const h = harness(t)
  const callbacks = [
    {
      ...group,
      msgtype: 'richText',
      content: JSON.stringify({
        richText: [
          { text: '比较' },
          { type: 'picture', downloadCode: 'privatecode1' },
          { type: 'picture', downloadCode: 'privatecode2' },
          { text: '两张图' },
        ],
      }),
    },
    { ...dm, msgtype: 'file', content: { downloadCode: 'privatecode3', fileName: file.filename } },
    { ...dm, msgtype: 'audio', content: { downloadCode: 'privatecode4', recognition: '识别文本' } },
    { ...dm, msgtype: 'video', content: { downloadCode: 'privatecode5', videoType: 'mp4' } },
    {
      ...dm,
      msgtype: 'text',
      text: {
        content: '比较',
        isReplyMsg: true,
        repliedMsg: {
          msgType: 'richText',
          content: JSON.stringify({
            richText: [{ text: '引用的图片' }, { type: 'picture', downloadCode: 'privatecode6' }],
          }),
        },
      },
    },
    { ...dm, msgtype: 'picture', content: { downloadCode: 'privatecode7' }, senderId: 'other' },
    { ...dm, msgtype: 'picture', content: { downloadCode: 'privatecode8' }, robotCode: 'other' },
  ]
  const received: Incoming[] = []
  await dingtalk(
    {
      ...h.c,
      state: () => {},
      notify: () => {},
      cursor: async () => {},
      deliver: async (m) => {
        received.push(m)
      },
    },
    async (_c, _url, _domain, make) => {
      const handler = make(() => {})
      callbacks.forEach((message, i) => {
        const data = JSON.stringify({
          ...message,
          msgId: `m${i}`,
          sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=test',
        })
        handler.message(
          { send: () => {} } as unknown as WebSocket,
          Buffer.from(
            JSON.stringify({
              data,
              type: 'CALLBACK',
              headers: { topic: '/v1.0/im/bot/messages/get', messageId: `message${i}` },
            }),
          ),
        )
      })
    },
  )
  assert.equal(received.length, 6)
  assert.equal(received[0].text, '比较两张图')
  assert.deepEqual(
    received[0].media?.map((m) => m.kind),
    ['image', 'image'],
  )
  assert.equal(received[1].media?.[0].filename, file.filename)
  assert.equal(received[2].media?.[0].voiceText, '识别文本')
  assert.equal(received[3].media?.[0].mimeType, 'video/mp4')
  assert.equal(received[4].quote, '引用的图片')
  assert.equal(received[4].media?.[0].kind, 'image')
  assert.equal(received[5].media, undefined)
  assert.equal(received[5].sendMedia, undefined)
  assert.doesNotMatch(JSON.stringify(received), /privatecode/)
  assert.equal(h.authorizations(), 0)
  await received[0].sendMedia!(image, signal)
  await received[1].sendMedia!(file, signal)
  assert.deepEqual(h.uploads, [
    { type: 'image', name: image.filename },
    { type: 'file', name: file.filename },
  ])
  assert.deepEqual(h.requests, [
    {
      path: '/v1.0/robot/groupMessages/send',
      body: {
        openConversationId: group.conversationId,
        robotCode: 'robot',
        msgKey: 'sampleImageMsg',
        msgParam: JSON.stringify({ photoURL: 'media-1' }),
      },
    },
    {
      path: '/v1.0/robot/oToMessages/batchSend',
      body: {
        userIds: [dm.senderStaffId],
        robotCode: 'robot',
        msgKey: 'sampleFile',
        msgParam: JSON.stringify({ mediaId: 'media-2', fileName: file.filename, fileType: 'pdf' }),
      },
    },
  ])
  assert.equal(h.authorizations(), 1)
})

test('DingTalk only exchanges a code after validation and never follows an inbound caller URL', async (t) => {
  const h = harness(t)
  const payload = {
    ...dm,
    msgtype: 'picture',
    content: { downloadCode: 'code', size: 3, downloadUrl: 'https://bad.example' },
    repliedMsg: { text: 'outside', conversationId: 'wrong' },
  }
  const item = dingMedia(h.c, payload, h.client, async (url, stop, max) => {
    assert.equal(url, cdn)
    assert.equal(stop.aborted, false)
    assert.equal(max, 3)
    return Buffer.from('pic')
  })
  assert.equal(item.quote, undefined)
  const download = item.media![0].download
  await assert.rejects(download(signal, 2), MediaTooLarge)
  await assert.rejects(download(AbortSignal.abort(), 3))
  assert.equal(h.authorizations(), 0)
  assert.equal((await download(signal, 3)).toString(), 'pic')
  assert.deepEqual(h.requests, [
    {
      path: '/v1.0/robot/messageFiles/download',
      body: { robotCode: 'robot', downloadCode: 'code' },
    },
  ])
  h.binding.abort()
  await assert.rejects(download(signal, 3))
  assert.equal(h.requests.length, 1)
})

test('DingTalk CDN requests use pinned HTTPS, no app credentials, no redirects and enforce both declared/streaming limits', async () => {
  let reads = 0
  const deps = {
    resolver,
    fetchImpl: async (url: string, init: Record<string, unknown>) => {
      reads++
      assert.equal(url, cdn.replace('http:', 'https:'))
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers, undefined)
      assert.ok(init.dispatcher)
      return new Response('pic')
    },
  }
  for (const invalid of [
    'https://bad.example',
    'https://user@auth.dingtalk.com/x',
    'https://untrusted.oss-cn-hangzhou.aliyuncs.com/file',
    'https://img.dingtalk.com.evil.example',
  ])
    await assert.rejects(readDingFile(invalid, signal, 3, deps))
  await assert.rejects(
    readDingFile(cdn, signal, 3, {
      ...deps,
      resolver: { ...resolver, resolve4: async () => ['127.0.0.1'] },
    }),
  )
  assert.equal(reads, 0)
  assert.equal((await readDingFile(cdn, signal, 3, deps)).toString(), 'pic')
  await assert.rejects(readDingFile(cdn, signal, 2, deps), DingTooLarge)
  await assert.rejects(
    readDingFile(cdn, signal, 3, {
      resolver,
      fetchImpl: async () => new Response('pic', { headers: { 'content-length': '6' } }),
    }),
    DingTooLarge,
  )
  await assert.rejects(
    readDingFile(cdn, signal, 3, {
      resolver,
      fetchImpl: async () => new Response('pic', { status: 302 }),
    }),
  )
})

test('DingTalk unsupported formats or untrusted destinations do not upload; ambiguous, limited and invalid recipients do not retry', async (t) => {
  const h = harness(t)
  for (const invalid of [
    { ...dm, senderStaffId: undefined },
    { ...dm, senderCorpId: 'other', chatbotCorpId: 'mine' },
    { ...group, isInAtList: false },
    { ...group, robotCode: 'different' },
  ])
    assert.equal(dingMedia(h.c, invalid, h.client).sendMedia, undefined)
  const send = dingMedia(h.c, dm, h.client).sendMedia!
  await assert.rejects(send({ ...file, filename: 'report.txt' }, signal))
  await assert.rejects(send({ ...file, filename: '../report.pdf' }, signal))
  await assert.rejects(send({ ...file, kind: 'voice', filename: 'broken.amr' }, signal))
  await assert.rejects(send({ ...file, kind: 'video', filename: 'broken.mp4' }, signal))
  await assert.rejects(
    send({ ...file, content: Buffer.alloc(20 * 1024 * 1024 + 1) }, signal),
    MediaTooLarge,
  )
  assert.equal(h.authorizations(), 0)
  for (const ack of [
    {},
    { processQueryKey: 'x', flowControlledStaffIdList: [dm.senderStaffId] },
    { processQueryKey: 'x', invalidStaffIdList: [dm.senderStaffId] },
  ]) {
    h.options.ack = ack
    await assert.rejects(send(image, signal), /not acknowledged/)
  }
  assert.equal(h.requests.length, 3)
  h.options.uploadError = true
  await assert.rejects(send(file, signal), { message: 'DingTalk media upload failed' })
  h.options.uploadError = false
  h.options.abortOnUpload = true
  await assert.rejects(send(file, signal))
  assert.equal(h.requests.length, 3)
  assert.equal(h.uploads.length, 5)
})

test('DingTalk voice and video send actual duration in the correct units and a separate cover media ID', async (t) => {
  const h = harness(t)
  const send = dingMedia(h.c, dm, h.client).sendMedia!
  const voice = Buffer.concat([Buffer.from('#!AMR\n'), Buffer.alloc(13 * 50)])
  await send({ kind: 'voice', filename: 'note.amr', mimeType: 'audio/amr', content: voice }, signal)
  const box = (name: string, payload: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(payload.length + 8)
    head.write(name, 4)
    return Buffer.concat([head, payload])
  }
  const header = Buffer.alloc(20)
  header.writeUInt32BE(1000, 12)
  header.writeUInt32BE(4500, 16)
  const mp4 = Buffer.concat([box('ftyp', Buffer.from('isom')), box('moov', box('mvhd', header))])
  await send({ kind: 'video', filename: 'clip.mp4', mimeType: 'video/mp4', content: mp4 }, signal)
  assert.deepEqual(
    h.uploads.map((u) => u.type),
    ['voice', 'video', 'image'],
  )
  assert.deepEqual(
    h.requests.map((r) => r.body.msgKey),
    ['sampleAudio', 'sampleVideo'],
  )
  assert.deepEqual(JSON.parse(h.requests[0].body.msgParam), {
    mediaId: 'media-1',
    duration: '1000',
  })
  assert.deepEqual(JSON.parse(h.requests[1].body.msgParam), {
    videoMediaId: 'media-2',
    picMediaId: 'media-3',
    duration: '5',
    videoType: 'mp4',
  })
})

test('DingTalk pairing accepts only a standalone plain text challenge, never quoted or attached codes', (t) => {
  const h = harness(t)
  const channel = { ...h.c, bot: { ...h.c.bot, sender: undefined, challenge: '123456' } }
  const plain = { ...dm, msgtype: 'text', text: { content: '123456' } }
  assert.equal(dingMedia(channel, plain, h.client).text, '123456')
  for (const message of [
    {
      ...plain,
      msgtype: 'richText',
      content: { richText: [{ type: 'picture', downloadCode: 'a' }, { text: '123456' }] },
    },
    { ...plain, msgtype: 'picture', content: { downloadCode: 'a' } },
    { ...plain, msgtype: 'audio', content: { recognition: '123456' } },
    { ...plain, text: { ...plain.text, isReplyMsg: true, repliedMsg: { text: 'hi' } } },
    { ...plain, originalMsgId: 'quoted' },
    { ...plain, content: JSON.stringify({ repliedMsg: { msgType: 'file' } }) },
  ])
    assert.deepEqual(dingMedia(channel, message, h.client), { text: '' })
  assert.equal(h.authorizations(), 0)
})
