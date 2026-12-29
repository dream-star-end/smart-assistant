import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAlbumQueue } from '../chatApps/album.js'
import { wechat } from '../chatApps/personal.js'
import type { Incoming, InboundMedia } from '../chatApps/protocol.js'

const media: InboundMedia = { kind: 'image', download: async () => Buffer.from('img') }
const message = (id: string, text: string, extra: Partial<Incoming> = {}): Incoming => ({
  sender: 'owner',
  id,
  text,
  reply: async () => {},
  ...extra,
})
const photo = (id: string, extra: Partial<Incoming> = {}) =>
  message(id, '', { media: [media], ...extra })
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
function gate() {
  let release!: () => void
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
  return { wait, release }
}

test('same-chat album + caption uses the newest target once, and photos alone wait at most one second', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: Incoming[] = []
  const replies: string[] = []
  const ack = gate()
  const q = createAlbumQueue(
    new AbortController().signal,
    async (m) => {
      events.push(m)
      await ack.wait
      await m.reply('answer')
    },
    async () => assert.fail(),
  )
  let completed = 0
  const photos = ['a', 'b'].map((id) =>
    q.enqueue(photo(id, { reply: async () => assert.fail() })).then(() => completed++),
  )
  t.mock.timers.tick(999)
  assert.equal(events.length, 0)
  const last = q.enqueue(
    message('c', '对比差异', { dmToken: 'last', reply: async (text) => void replies.push(text) }),
  )
  assert.equal(events.length, 1)
  const [one] = events
  assert.equal(one.id, 'c')
  assert.equal(one.dmToken, 'last')
  assert.equal(one.text, '对比差异')
  assert.deepEqual(one.media, [media, media])
  assert.equal(completed, 0)
  ack.release()
  await Promise.all([...photos, last])
  assert.deepEqual(replies, ['answer'])
  assert.equal(completed, 2)
  const p = q.enqueue(photo('d'))
  t.mock.timers.tick(990)
  const p2 = q.enqueue(photo('e'))
  t.mock.timers.tick(10)
  await Promise.all([p, p2])
  assert.equal(events.length, 2)
  assert.equal(events[1]!.id, 'e')
})

test('explicit captions and pure text run immediately; an attachment cannot cross quote, sender or thread boundaries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const events: Incoming[] = []
  const q = createAlbumQueue(
    new AbortController().signal,
    async (m) => void events.push(m),
    async () => assert.fail(),
  )
  await q.enqueue(message('first', '完整图文', { media: [media] }))
  await q.enqueue(message('second', '文字'))
  const group = q.enqueue(photo('g', { group: 'A' }))
  await q.enqueue(message('dm', '本人私聊'))
  await q.enqueue(message('group', '独立群聊', { group: 'B' }))
  await q.enqueue(message('other', '另一人', { sender: 'other', group: 'A' }))
  const quote = q.enqueue(message('quote', '引用补问', { quote: '另一条消息', group: 'A' }))
  assert.equal(q.pending({ sender: 'owner', group: 'A' }), 2)
  t.mock.timers.tick(1000)
  await Promise.all([group, quote])
  assert.deepEqual(
    events.map((m) => m.id),
    ['first', 'second', 'dm', 'group', 'other', 'g', 'quote'],
  )
  assert.equal(events.at(-2)!.text, '')
  assert.ok(!events.at(-1)!.media)
})

test('queued plain text is acknowledged once, never absorbs approvals, and QQ conserves the typing sequence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const calls: Incoming[] = []
  const busy: string[] = []
  const acks: string[] = []
  const gate1 = gate()
  const q = createAlbumQueue(
    new AbortController().signal,
    async (m) => {
      calls.push(m)
      if (m.id === 'active') await gate1.wait
    },
    async (m, reason) => void busy.push(`${m.text}:${reason}`),
    async (m, pos) => void acks.push(`${m.text}:${pos}`),
    'qq',
  )
  const active = q.enqueue(message('active', '先处理'))
  const follow = q.enqueue(message('follow', '追加问题', { typing: async () => {} }))
  t.mock.timers.tick(350)
  assert.deepEqual(acks, ['追加问题:1'])
  assert.equal(q.pending({ sender: 'owner' }), 1)
  const caption = q.enqueue(photo('image'))
  for (const text of ['确认 00FF', '取消', '轻量', '/approve 1234', '停止', '重发附件', '同意', '继续'])
    await q.enqueue(message(text, text))
  assert.equal(busy.length, 8)
  assert.ok(busy.every((e) => e.endsWith(':command')))
  t.mock.timers.tick(1000)
  const naturalFollow = q.enqueue(message('natural-follow', '继续 帮我对比下价格'))
  const naturalAgree = q.enqueue(message('natural-agree', '同意 把第三段也加上'))
  assert.equal(busy.length, 8)
  gate1.release()
  await Promise.all([active, follow, caption, naturalFollow, naturalAgree])
  assert.deepEqual(
    calls.map((m) => m.id),
    ['active', 'follow', 'image', 'natural-follow', 'natural-agree'],
  )
  assert.equal(calls[2]!.text, '')
  assert.equal(calls[1]!.typing, undefined)
})

test('stop clears only the sender’s own pending media; binding abort clears all waiting work', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const ctrl = new AbortController()
  const calls: string[] = []
  const q = createAlbumQueue(
    ctrl.signal,
    async (m) => void calls.push(m.id),
    async () => assert.fail(),
  )
  const a = q.enqueue(photo('a'))
  const b = q.enqueue(photo('b', { group: 'B' }))
  const c = q.enqueue(photo('c', { group: 'B' }))
  assert.equal(q.clear({ sender: 'owner' }), 1)
  await a
  assert.equal(q.pending({ sender: 'owner', group: 'B' }), 1)
  ctrl.abort()
  await Promise.all([b, c])
  t.mock.timers.tick(5000)
  await q.enqueue(photo('d'))
  assert.deepEqual(calls, [])
})

test('bounded queue expires old messages, reports overflow and recovers from a failed active turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const notices: string[] = []
  const active = gate()
  const q = createAlbumQueue(
    new AbortController().signal,
    async (m) => {
      if (m.id === 'first') {
        await active.wait
        throw new Error('failed')
      }
      assert.equal(m.id, 'new')
    },
    async (m, reason) => void notices.push(`${m.id} ${reason}`),
  )
  const first = assert.rejects(q.enqueue(message('first', 'question')), /failed/)
  const waiting = ['1', '2', '3', '4', '5'].map((n) => q.enqueue(message(n, 'queued')))
  assert.deepEqual(notices, ['5 overflow'])
  t.mock.timers.tick(300000)
  await Promise.all(waiting)
  assert.equal(notices.length, 5)
  assert.equal(q.pending({ sender: 'owner' }), 0)
  active.release()
  await first
  await q.enqueue(message('new', 'question'))
})

test('WeChat adapter reads ahead and merges a photo and its next-poll caption before acknowledging either cursor', async (t) => {
  const ctrl = new AbortController()
  const inbox = gate()
  const commit = gate()
  const events: Incoming[] = []
  const cursors: string[] = []
  const requests: string[] = []
  const q = createAlbumQueue(
    ctrl.signal,
    async (m) => {
      events.push(m)
      inbox.release()
      await commit.wait
    },
    async () => assert.fail(),
  )
  const msg = (n: number, item: object) => ({
    from_user_id: 'owner@im.wechat',
    message_id: n,
    context_token: `ctx${n}`,
    item_list: [item],
  })
  const image = msg(1, { type: 2, image_item: { media: {} } })
  const words = msg(2, { type: 1, text_item: { text: '解释一下' } })
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.ok(url.endsWith('/getupdates'))
    const cursor = JSON.parse(String(init.body)).get_updates_buf
    requests.push(cursor)
    if (!cursor) return Response.json({ msgs: [image], get_updates_buf: 'a' })
    if (cursor === 'a') return Response.json({ msgs: [image, words], get_updates_buf: 'b' })
    return new Promise<Response>((_, reject) =>
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true }),
    )
  })
  const task = wechat({
    bot: { id: 'bot', secret: 'unused', sender: 'owner' },
    signal: ctrl.signal,
    state: () => {},
    notify: () => {},
    deliver: q.enqueue,
    cursor: async (cursor) => {
      cursors.push(cursor)
      if (cursor === 'b') ctrl.abort()
    },
  })
  t.after(() => ctrl.abort())
  await inbox.wait
  await settle()
  assert.deepEqual(cursors, [])
  assert.equal(events.length, 1)
  assert.equal(events[0]!.text, '解释一下')
  assert.equal(events[0]!.dmToken, 'ctx2')
  assert.equal(events[0]!.media?.length, 1)
  commit.release()
  await task
  assert.deepEqual(cursors, ['a', 'b'])
  assert.deepEqual(requests.slice(0, 2), ['', 'a'])
})
