import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ChatHub, matchIncoming, type ChatRequest } from '../chatApps/hub.js'
import type { Channel, Incoming, Platform, Adapter } from '../chatApps/protocol.js'
import type { ChatStore, Row } from '../chatApps/store.js'
import { Frame } from '../chatApps/feishu.js'
import { collectAnswer } from '../ws/bridge/pairedTurn.js'

const row = {
  uid: '7',
  platform: 'wecom',
  revision: '78b5b8ba-e141-4209-8420-937fcb413da8',
  agent: 'main',
  model: 'model-a',
  verified_at: null,
  allow_group: false,
  paused: false,
  expires_at: new Date(Date.now() + 60000),
} as Row
const message: Incoming = { sender: 'owner', id: '1', text: 'code', reply: async () => {} }
test('pairing requires private code, verified sender, explicit group policy and active status', () => {
  const bot = { id: 'example', secret: 'test', challenge: 'code' }
  assert.equal(matchIncoming(bot, row, message), true)
  assert.equal(matchIncoming(bot, row, { ...message, group: 'group' }), false)
  assert.equal(matchIncoming(bot, row, { ...message, text: 'hi' }), false)
  assert.equal(matchIncoming(bot, { ...row, expires_at: new Date(0) }, message), false)
  const ok = { ...row, verified_at: new Date(), expires_at: null }
  const bound = { ...bot, sender: 'owner' }
  assert.equal(matchIncoming(bound, ok, { ...message, sender: 'other' }), false)
  assert.equal(matchIncoming(bound, { ...ok, paused: true }, message), false)
  assert.equal(matchIncoming(bound, ok, { ...message, group: 'group' }), false)
  assert.equal(
    matchIncoming(bound, { ...ok, allow_group: true }, { ...message, group: 'group' }),
    true,
  )
})
test('Feishu service frames retain full ack sequence and body', () => {
  const source = {
    seq: '9007199254740998',
    log: '9007199254740997',
    headers: [{ key: 'type', value: 'event' }],
    service: 35,
    method: 1,
    payload: Buffer.from('{}'),
  }
  const decoded = Frame.toObject(Frame.decode(Frame.encode(source).finish()), { longs: String })
  assert.equal(decoded.log, source.log)
  assert.deepEqual(decoded.headers, source.headers)
  assert.equal(decoded.payload.toString(), '{}')
})
test('only the exact turn returns visible text, never sub-agent thinking or tool JSON', () => {
  const answers: string[] = []
  let sent = 0
  const cb = collectAnswer(
    {
      peer: 'one',
      agent: 'main',
      model: 'model-a',
      text: 'hi',
      uid: 7n,
      message: 'm',
      signal: new AbortController().signal,
      current: async () => true,
    },
    () => sent++,
    (v) => answers.push(v),
  )
  cb({ type: 'sys.relay_ready' })
  cb({ type: 'sys.relay_ready' })
  const visible = {
    type: 'outbound.message',
    peer: { id: 'one' },
    clientMessageId: 'm',
    blocks: [{ kind: 'text', text: 'hi' }],
    isFinal: true,
  }
  cb({ ...visible, clientMessageId: 'other' })
  cb({ ...visible, peer: { id: 'two' } })
  cb({
    ...visible,
    blocks: [
      { kind: 'thinking', text: 'private' },
      { kind: 'text', text: 'nested', parentToolUseId: 'p' },
      ...visible.blocks,
    ],
  })
  assert.deepEqual(answers, ['hi'])
  assert.equal(sent, 1)
})
test('lifecycle: failed DM ack stays unverified, replay and other senders drop, revocation fences late send', async () => {
  let channel!: Channel
  let r = { ...row }
  let exists = true
  const store = {
    list: async () => (exists ? [r] : []),
    current: async () => exists,
    replied: async () => {},
    persist: async () => {
      r = { ...r, verified_at: new Date(), expires_at: null }
      return r
    },
    mutate: async () => {
      exists = false
      return true
    },
  } as unknown as ChatStore
  const requests: ChatRequest[] = []
  const replies: string[] = []
  const hub = new ChatHub(
    store,
    async (input) => {
      requests.push(input)
      return 'hello'
    },
    undefined,
    {
      wecom: async (c: Channel) => {
        channel = c
        c.state('online')
        await new Promise<void>((done) => c.signal.addEventListener('abort', () => done()))
      },
    } as Record<Platform, Adapter>,
    () => ({ id: 'app', secret: 'never-echo', challenge: 'code' }),
  )
  await hub.start()
  try {
    const send = (id: string, sender = 'owner') =>
      channel.deliver({
        ...message,
        id,
        sender,
        reply: async (text) => {
          replies.push(text)
        },
      })
    await channel.deliver({
      ...message,
      reply: async () => {
        throw new Error('reject')
      },
    })
    assert.equal((await hub.list('7'))[0]!.verified, false)
    await send('2')
    const view = await hub.list('7')
    assert.equal(view[0]!.verified, true)
    assert.equal(JSON.stringify(view).includes('never-echo'), false)
    await send('3', 'stranger')
    await send('4')
    await send('4')
    assert.equal(requests.length, 1)
    assert.equal(replies.length, 2)
    assert.equal(requests[0]!.uid, '7')
    await hub.change('7', 'wecom', {
      action: 'remove',
      revision: r.revision,
      id: '',
      secret: '',
      model: '',
      group: false,
      agent: '',
    })
    assert.equal(await requests[0]!.current(), false)
    await send('5')
    assert.equal(replies.length, 2)
  } finally {
    hub.stop()
  }
})
test('QR poll cannot cross users or outlive cancellation', async () => {
  const store = { list: async () => [] } as unknown as ChatStore
  const hub = new ChatHub(
    store,
    async () => '',
    async () => ({ url: 'https://q.qq.com/', interval: 2000, poll: async () => 'wait' }),
  )
  await hub.start()
  try {
    const q = {
      id: '',
      secret: '',
      action: 'scan',
      model: 'model-a',
      agent: '',
      revision: '',
      group: false,
    }
    const scan = await hub.change('7', 'qq', q)
    assert.ok('id' in scan && scan.id)
    const op = { ...q, id: scan.id, action: 'poll' }
    assert.equal((await hub.change('8', 'qq', op)).status, 'expired')
    assert.equal((await hub.change('7', 'qq', op)).status, 'wait')
    await hub.change('7', 'qq', { ...op, action: 'cancel' })
    assert.equal((await hub.change('7', 'qq', op)).status, 'expired')
  } finally {
    hub.stop()
  }
})

test('QQ reminders: opt-in belongs to verified binding, deduplicates retries and stops on opt-out or pause', async () => {
  let r: Row = { ...row, platform: 'qq', verified_at: new Date(), expires_at: null }
  let sealed = { id: 'sample', secret: 'test-only', sender: 'owner', qqReminders: false }
  let valid = true
  const repo = {
    list: async () => [r],
    current: async () => valid && !r.paused,
    persist: async (_r: Row, bot: typeof sealed) => {
      sealed = bot
      return r
    },
    mutate: async () => {
      r = { ...r, paused: true }
      return true
    },
  } as unknown as ChatStore
  const sent: string[] = []
  const hub = new ChatHub(
    repo,
    async () => '',
    undefined,
    {
      qq: async (c: Channel) => {
        c.state('online')
        c.notify(async (text) => {
          sent.push(text)
        })
        await new Promise<void>((done) => c.signal.addEventListener('abort', () => done()))
      },
    } as Record<Platform, Adapter>,
    () => sealed,
  )
  const action = {
    id: '',
    secret: '',
    model: '',
    agent: '',
    group: false,
    revision: r.revision,
    action: 'reminders',
    enabled: true,
  }
  const push = (id: string) => hub.sendQqReminder('7', id, 'private')
  await hub.start()
  try {
    assert.equal(await push('off'), false)
    await assert.rejects(hub.change('8', 'qq', action))
    await assert.rejects(hub.change('7', 'qq', { ...action, revision: 'other' }))
    await hub.change('7', 'qq', action)
    assert.equal(sealed.qqReminders, true)
    assert.deepEqual(await Promise.all([push('a'), push('a')]), [true, true])
    assert.deepEqual(sent, ['private'])
    valid = false
    assert.equal(await push('revoked'), false)
    valid = true
    await hub.change('7', 'qq', { ...action, enabled: false })
    assert.equal(await push('b'), false)
    await hub.change('7', 'qq', action)
    await hub.change('7', 'qq', { ...action, action: 'pause' })
    assert.equal(await push('c'), false)
    assert.equal(sent.length, 1)
  } finally {
    hub.stop()
  }
})
