import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createIlinkDirectSession } from '../iLinkDirect.js'
import { directContent } from '../iLinkDirectMedia.js'
import { detectIsoStillImage } from '../iLinkContent.js'
import { prepareIlinkUpload } from '../iLinkMediaCodec.js'

function ftyp(major: string, compatible = '') {
  const data = Buffer.from(`....ftyp${major}0000${compatible}`)
  data.writeUInt32BE(data.length)
  return data
}

test('still-image BMFF brands stay distinct from videos, including compatible brands but never payload bytes', () => {
  assert.equal(detectIsoStillImage(ftyp('avif')), 'avif')
  assert.equal(detectIsoStillImage(ftyp('mif1', 'avif')), 'avif')
  assert.equal(detectIsoStillImage(ftyp('heic')), 'heic')
  assert.equal(detectIsoStillImage(ftyp('mif1', 'heix')), 'heic')
  assert.equal(detectIsoStillImage(ftyp('mif1')), 'heif')
  assert.equal(detectIsoStillImage(Buffer.concat([ftyp('mp42'), Buffer.from('avif')])), undefined)
  const broken = ftyp('isom', 'heic')
  broken.writeUInt32BE(900)
  assert.equal(detectIsoStillImage(broken), undefined)
})

test('direct attachment retains caption positions and validates encrypted and unencrypted HEIF downloads', async (t) => {
  const cdn = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=fixture'
  const original = ftyp('mif1', 'heic')
  const encrypted = prepareIlinkUpload(original)
  const text = (value: string) => ({ type: 1, text_item: { text: value } })
  const photo = (media: object) => ({ type: 2, image_item: { media } })
  const signal = new AbortController().signal
  const data = directContent(
    [
      text('原图'),
      photo({ full_url: cdn }),
      text('更新后'),
      photo({
        encrypt_query_param: 'second',
        aes_key: Buffer.from(encrypted.aesKeyHex).toString('base64'),
      }),
    ],
    signal,
  )
  assert.deepEqual(
    data.media?.map((item) => item.textOffset),
    [2, '原图\n更新后'.length],
  )
  t.mock.method(
    globalThis,
    'fetch',
    async (url: string) =>
      new Response(new Uint8Array(url === cdn ? original : encrypted.encrypted)),
  )
  for (const image of data.media!) {
    assert.deepEqual(await image.download(signal, 1024), original)
    await assert.rejects(image.download(signal, original.length - 1), RangeError)
  }
})

function batch(id: number, next: string) {
  return Response.json({
    get_updates_buf: next,
    msgs: [
      {
        from_user_id: 'owner@im.wechat',
        context_token: `ctx${id}`,
        message_id: id,
        item_list: [{ type: 1, text_item: { text: 'hello' } }],
      },
    ],
  })
}
function session() {
  return createIlinkDirectSession({
    botToken: 'test-only',
    cursor: 'start',
    notificationTarget: null,
  })
}
test('a late failure in the first page prevents committing any later page even if all later replies succeeded', async (t) => {
  const requests: string[] = []
  const received: string[] = []
  const saved: string[] = []
  let fail!: (error: unknown) => void
  const earlier = new Promise<void>((_, reject) => {
    fail = reject
  })
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)).get_updates_buf)
    if (requests.length === 1) return batch(1, 'a')
    assert.equal(requests.length, 2)
    return batch(2, 'b')
  })
  await assert.rejects(
    session().run({
      signal: new AbortController().signal,
      online: () => {},
      canPipeline: () => true,
      async receive(m) {
        received.push(m.id)
        if (m.id === '1') return earlier
        fail(new Error('failed earlier page'))
      },
      saveCursor: async (next) => void saved.push(next),
    }),
    /failed earlier page/,
  )
  assert.deepEqual(requests, ['start', 'a'])
  assert.deepEqual(received, ['1', '2'])
  assert.deepEqual(saved, [])
})

test('revoking a binding during a long poll cancels it and leaves the unprocessed cursor intact', async (t) => {
  const ctrl = new AbortController()
  let count = 0
  let pollingSignal: AbortSignal | undefined
  let release!: () => void
  const waiting = new Promise<void>((resolve) => {
    release = resolve
  })
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    if (++count === 1) return batch(1, 'a')
    pollingSignal = init.signal!
    return new Promise<Response>((_, reject) => {
      pollingSignal!.addEventListener('abort', () => reject(pollingSignal!.reason), { once: true })
      ctrl.abort()
    })
  })
  const saved: string[] = []
  assert.equal(
    await session().run({
      signal: ctrl.signal,
      online: () => {},
      canPipeline: () => true,
      receive: () => waiting,
      saveCursor: async (value) => void saved.push(value),
    }),
    'stopped',
  )
  release()
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(pollingSignal?.aborted, true)
  assert.equal(count, 2)
  assert.deepEqual(saved, [])
})
