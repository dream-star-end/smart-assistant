import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createIlinkDirectSession } from '../iLinkDirect.js'

test('only a fresh, unused iLink DM can spend a progress receipt and still send the final', async (t) => {
  const abort = new AbortController()
  const sent: string[] = []
  const base = {
    from_user_id: 'owner@im.wechat',
    item_list: [{ type: 1, text_item: { text: 'hi' } }],
  }
  const messages = ['first', 'queued', 'notified'].map((id) => ({
    ...base,
    seq: id,
    context_token: id,
  }))
  const session = createIlinkDirectSession({
    botToken: 'test-only',
    notificationTarget: { senderId: 'owner', contextToken: 'notified' },
  })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/getupdates'))
      return Response.json({ msgs: messages, get_updates_buf: 'done' })
    if (url.endsWith('/getconfig')) return Response.json({})
    assert.ok(url.endsWith('/sendmessage'))
    const { msg } = JSON.parse(String(init.body))
    sent.push(`${msg.context_token}:${msg.item_list[0].text_item.text}`)
    return Response.json({ ret: 0 })
  })
  await session.run({
    signal: abort.signal,
    online: () => {},
    receive: async (message) => {
      assert.equal(await message.typing(true), false)
      if (message.id === 'queued') await message.reply('queued')
      if (message.id === 'notified') await session.notify('notified')
      await message.progress('waiting')
      await message.progress('duplicate')
      await message.reply('answer')
    },
    saveCursor: async () => abort.abort(),
  })
  assert.deepEqual(sent, [
    'first:waiting',
    'first:answer',
    'queued:queued',
    'queued:answer',
    'notified:notified',
    'notified:answer',
  ])
})
