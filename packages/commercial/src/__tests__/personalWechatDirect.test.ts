import assert from 'node:assert/strict'
import { test } from 'node:test'
import { wechat } from '../chatApps/personal.js'
import { InvalidBot, MediaTooLarge, type Channel } from '../chatApps/protocol.js'
import { begin } from '../chatApps/registration.js'

test('WeChat scan keeps its poll key private and does not bind the QR login user as a DM', async (t) => {
  const key = 'attempt+key=/'
  let result: object = new DOMException('timeout', 'AbortError')
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const request = new URL(url)
    if (request.pathname.endsWith('/get_bot_qrcode'))
      return Response.json({ qrcode: key, qrcode_img_content: 'https://example.test/qr' })
    assert.equal(request.pathname, '/ilink/bot/get_qrcode_status')
    assert.equal(request.searchParams.get('qrcode'), key)
    if (result instanceof Error) throw result
    return Response.json(result)
  })
  const scan = await begin('wechat')
  assert.deepEqual(JSON.parse(JSON.stringify(scan)), { url: 'https://example.test/qr', interval: 1200 })
  assert.equal(await scan.poll(), 'wait')
  result = new Error('transport')
  await assert.rejects(scan.poll(), /transport/)
  for (const status of ['expired', 'blocked', 'canceled', 'cancelled']) {
    result = { status }
    assert.equal(await scan.poll(), 'expired')
  }
  result = { status: 'confirmed', ilink_bot_id: 'bot', ilink_user_id: 'login' }
  assert.equal(await scan.poll(), 'wait')
  result = { ...result, bot_token: 'test-only', context_token: 'not-a-DM' }
  assert.deepEqual(await scan.poll(), { id: 'bot', secret: 'test-only' })
})

test('WeChat rejects invalid bindings terminally but lets the supervisor retry other failures', async (t) => {
  const channel: Channel = {
    bot: { id: 'bot', secret: 'test-only' },
    signal: new AbortController().signal,
    state: () => assert.fail('must not go online'),
    notify: () => {},
    cursor: async () => assert.fail('must not commit a cursor'),
    deliver: async () => assert.fail('must not deliver'),
  }
  let response: object = {}
  t.mock.method(globalThis, 'fetch', async () => Response.json(response))
  for (const field of ['errcode', 'ret']) {
    for (const code of [-14, 40001, 40014]) {
      response = { [field]: code }
      await assert.rejects(wechat(channel), InvalidBot)
    }
    response = { [field]: 1 }
    await assert.rejects(wechat(channel), (error: Error) =>
      !(error instanceof InvalidBot) && error.message === 'ilink failed',
    )
  }
})

test('WeChat adapter passes through quotes and maps declared and streamed limits, not network errors', async (t) => {
  const ctrl = new AbortController()
  const cdn = 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=mock'
  const item = {
    type: 2,
    image_item: { media: { full_url: cdn } },
    ref_msg: { title: '原图' },
  }
  let transfers = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/getupdates')) {
      const msg = {
        from_user_id: 'owner@im.wechat',
        context_token: 'fixture',
        message_id: 1,
        item_list: [item],
      }
      return Response.json({ msgs: [msg], get_updates_buf: 'next' })
    }
    assert.equal(url, cdn)
    transfers++
    if (transfers === 1) return new Response('12345', { headers: { 'content-length': '5' } })
    if (transfers === 2) return new Response('12345')
    return new Response('', { status: 503 })
  })
  await wechat({
    bot: { id: 'bot', secret: 'test-only' },
    signal: ctrl.signal,
    state: () => {},
    notify: () => {},
    cursor: async () => ctrl.abort(),
    deliver: async (m) => {
      assert.equal(m.quote, '原图')
      assert.equal(m.sender, 'owner')
      assert.equal(m.media?.length, 1)
      assert.equal(m.media?.[0].kind, 'image')
      assert.equal(typeof m.sendMedia, 'function')
      assert.equal(transfers, 0)
      const get = () => m.media![0].download(ctrl.signal, 4)
      await assert.rejects(get(), MediaTooLarge)
      await assert.rejects(get(), MediaTooLarge)
      await assert.rejects(get(), /unavailable/)
    },
  })
  assert.equal(transfers, 3)
})
