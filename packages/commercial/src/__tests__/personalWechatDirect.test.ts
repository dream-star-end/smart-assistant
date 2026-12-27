import assert from 'node:assert/strict'
import { test } from 'node:test'
import { wechat } from '../chatApps/personal.js'
import { InvalidBot, type Channel } from '../chatApps/protocol.js'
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
