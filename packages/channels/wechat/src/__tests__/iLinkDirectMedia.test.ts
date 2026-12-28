import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { type IlinkDirectMessage, createIlinkDirectSession } from '../iLinkDirect.js'
import { prepareIlinkUpload } from '../iLinkMediaCodec.js'

const cdn = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=fixture'
const png = Buffer.from('89504e470d0a1a0a000001', 'hex')
const file = Buffer.from('%PDF-1.7 report')
const control = () => new AbortController().signal
const text = (value: string) => ({ type: 1, text_item: { text: value } })
const photo = (full_url: string) => ({ type: 2, image_item: { media: { full_url } } })

async function direct(
  t: TestContext,
  items: object[],
  fetchMedia: (url: string, init: RequestInit) => Promise<Response>,
  receive: (message: IlinkDirectMessage, abort: AbortController) => Promise<void>,
) {
  const abort = new AbortController()
  let count = 0
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/getupdates')) {
      const dm = {
        message_id: 1,
        from_user_id: 'owner@im.wechat',
        context_token: 'incoming',
        item_list: items,
      }
      return Response.json({ msgs: [{ ...dm, room_id: 'skip' }, dm], get_updates_buf: 'done' })
    }
    return fetchMedia(url, init)
  })
  const session = createIlinkDirectSession({
    botToken: 'test-only',
    notificationTarget: { senderId: 'unrelated', contextToken: 'not-the-current-message' },
  })
  await session.run({
    signal: abort.signal,
    online() {},
    receive: async (message) => {
      count++
      await receive(message, abort)
    },
    saveCursor: async () => abort.abort(),
  })
  assert.equal(count, 1)
}

test('DM: mixed caption, quoted image and files are lazy, scoped and retain order and transcripts', async (t) => {
  const pictures = [png, file, Buffer.from('ID3speech'), Buffer.from('video')]
  const wire = pictures.map(prepareIlinkUpload)
  const refs = wire.map((w, index) => ({
    encrypt_query_param: `private-${index}`,
    aes_key: Buffer.from(w.aesKeyHex).toString('base64'),
  }))
  const items = [
    {
      ...text('分析'),
      ref_msg: { title: '原图', message_item: { type: 2, image_item: { media: refs[0] } } },
    },
    { type: 4, file_item: { file_name: '../报告.pdf', media: refs[1] } },
    { type: 3, voice_item: { text: '保留转写', media: refs[2], encode_type: 7 } },
    { type: 5, video_item: { media: refs[3] } },
    photo(cdn),
    text('并比较'),
  ]
  const fetched: string[] = []
  await direct(
    t,
    items,
    async (url, init) => {
      fetched.push(url)
      assert.equal(new Headers(init.headers).has('authorization'), false)
      assert.equal(init.redirect, 'error')
      if (url === cdn) return new Response(new Uint8Array(png))
      const i = fetched.length - 1
      assert.equal(new URL(url).searchParams.get('encrypted_query_param'), `private-${i}`)
      return new Response(new Uint8Array(wire[i]!.encrypted))
    },
    async (message) => {
      assert.equal(fetched.length, 0)
      assert.equal(message.text, '分析\n并比较')
      assert.equal(message.quote, '原图')
      const parts = message.media!
      assert.deepEqual(
        parts.map((p) => p.kind),
        ['image', 'file', 'voice', 'video', 'image'],
      )
      assert.doesNotMatch(JSON.stringify(parts), /aes_key|private-|cdn\.weixin/)
      assert.equal(parts[1]!.filename, '报告.pdf')
      assert.equal(parts[2]!.voiceText, '保留转写')
      for (const [i, part] of parts.entries())
        assert.deepEqual(await part.download(control(), 100), pictures[i] ?? png)
      assert.equal(fetched.length, 5)
    },
  )
})

test('transcript-only speech and a quoted sentence stay separate without speculative network calls', async (t) => {
  await direct(
    t,
    [
      { type: 3, voice_item: { text: '我的语音' } },
      { ...text('补充'), ref_msg: { message_item: text('原话') } },
    ],
    async () => assert.fail('network'),
    async (m) => {
      assert.equal(m.quote, '原话')
      assert.equal(m.text, '[语音转写] 我的语音\n补充')
      assert.equal(m.media, undefined)
    },
  )
})

test('voice alone must not look like typed approval or a pairing code', async (t) => {
  await direct(
    t,
    [{ type: 3, voice_item: { text: ' 确认 ' } }],
    async () => assert.fail('network'),
    async (m) => {
      assert.equal(m.text, '[语音转写] 确认')
      assert.equal(m.media, undefined)
    },
  )
})

test('oversized batches remain detectable and untrusted links, redirects and oversize streams fail closed', async (t) => {
  const items = [
    photo('https://other.example/c2c/download'),
    photo('https://cdn.weixin.qq.com/other'),
    photo(cdn),
    photo(cdn),
    photo(cdn),
    photo(cdn),
    photo(cdn),
  ]
  let calls = 0
  await direct(
    t,
    items,
    async (url) => {
      assert.equal(url, cdn)
      calls++
      if (calls === 1) return Response.redirect('https://other.example/')
      if (calls === 2) return new Response('bad-image')
      return new Response(new Uint8Array(png))
    },
    async (msg, abort) => {
      const parts = msg.media!
      assert.equal(parts.length, 6)
      for (const p of parts.slice(0, 2))
        await assert.rejects(p.download(control(), 100), /destination/)
      assert.equal(calls, 0)
      await assert.rejects(parts[2]!.download(control(), 100), /unavailable/)
      await assert.rejects(parts[3]!.download(control(), 100), /invalid iLink photo/)
      await assert.rejects(parts[4]!.download(control(), 10), /exceeds limit/)
      abort.abort()
      await assert.rejects(parts[5]!.download(control(), 100), { name: 'AbortError' })
      assert.equal(calls, 3)
    },
  )
})

test('direct media uses its own context and requires a successful platform ACK', async (t) => {
  const sent: number[] = []
  await direct(
    t,
    [text('send')],
    async (url, init) => {
      if (url.endsWith('/getuploadurl')) {
        assert.equal(JSON.parse(String(init.body)).to_user_id, 'owner@im.wechat')
        return Response.json({ upload_param: 'mock' })
      }
      if (url.includes('/c2c/upload?')) {
        assert.equal(new Headers(init.headers).has('authorization'), false)
        return new Response('', { headers: { 'x-encrypted-param': 'mock' } })
      }
      assert.ok(url.endsWith('/sendmessage'))
      const { msg } = JSON.parse(String(init.body))
      assert.equal(msg.to_user_id, 'owner@im.wechat')
      assert.equal(msg.context_token, 'incoming')
      sent.push(msg.item_list[0].type)
      return Response.json({ ret: sent.length === 4 ? 1 : 0 })
    },
    async (msg) => {
      await msg.sendMedia({ kind: 'image', filename: 'demo.png', content: png }, control())
      await msg.sendMedia({ kind: 'file', filename: 'demo.pdf', content: file }, control())
      await msg.sendMedia(
        { kind: 'voice', filename: 'demo.mp3', content: Buffer.from('ID3audio') },
        control(),
      )
      await assert.rejects(
        msg.sendMedia({ kind: 'video', filename: 'demo.mp4', content: file }, control()),
        /rejected/,
      )
      assert.deepEqual(sent, [2, 4, 3, 5])
    },
  )
})

test('revocation while uploading suppresses the pending sendmessage', async (t) => {
  const calls: string[] = []
  const revoked = new AbortController()
  await direct(
    t,
    [text('send')],
    async (url) => {
      const { pathname } = new URL(url)
      calls.push(pathname)
      if (pathname.endsWith('/getuploadurl')) return Response.json({ upload_param: 'mock' })
      revoked.abort()
      return new Response('', { headers: { 'x-encrypted-param': 'mock' } })
    },
    async (msg) => {
      await assert.rejects(
        msg.sendMedia({ kind: 'file', filename: 'demo.pdf', content: file }, revoked.signal),
        { name: 'AbortError' },
      )
      assert.deepEqual(calls, ['/ilink/bot/getuploadurl', '/c2c/upload'])
    },
  )
})

test('Office files retain their format when downloaded at the plaintext size limit', async (t) => {
  const payload = Buffer.from('504b0304010203040102030401020304', 'hex')
  const wire = prepareIlinkUpload(payload)
  const names = ['报告.docx', '报价明细.xlsx', '讲义.pptx', `${'文'.repeat(130)}.xlsx`]
  const items = names.map((file_name) => ({
    type: 4,
    file_item: {
      file_name,
      len: String(payload.length),
      media: { full_url: cdn, aes_key: Buffer.from(wire.aesKeyHex).toString('base64') },
    },
  }))
  await direct(
    t,
    items,
    async () => new Response(new Uint8Array(wire.encrypted)),
    async (message) => {
      assert.equal(message.media?.length, 4)
      for (const [i, part] of message.media!.entries()) {
        assert.deepEqual(await part.download(control(), payload.length), payload)
        assert.equal(part.filename, i === 3 ? `${'文'.repeat(115)}.xlsx` : names[i])
        assert.equal(part.kind, 'file')
        assert.equal(part.size, payload.length)
        await assert.rejects(part.download(control(), payload.length - 1), RangeError)
      }
    },
  )
})
