import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPersonalChatDispatch } from '../bootstrap/personalChatApps.js'
import { ChatHub } from '../chatApps/hub.js'
import type { Adapter, Channel, Incoming, Platform } from '../chatApps/protocol.js'
import { replyTurn } from '../chatApps/replyTurn.js'
import type { ChatStore, Row } from '../chatApps/store.js'
import { collectAnswer } from '../ws/bridge/pairedTurn.js'

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
function setup(platform: Platform = 'wecom') {
  const events: string[] = []
  const controller = new AbortController()
  const opts = {
    platform,
    signal: controller.signal,
    current: async () => !controller.signal.aborted,
  }
  const message: Incoming = {
    id: 'incoming',
    sender: 'owner',
    text: 'question',
    reply: async (s) => void events.push(`normal:${s}`),
    stream: async (s, final) => void events.push((final ? 'final:' : 'preview:') + s),
  }
  return { events, controller, opts, message }
}

test('web frames → exact visible segment; filter split UI, errors, duplicates, children and late frames', () => {
  const { opts, events } = setup()
  const collect = collectAnswer(
    {
      ...opts,
      uid: 7n,
      agent: 'main',
      model: 'model',
      peer: 'peer',
      message: 'id',
      text: 'question',
      onPreview: (s) => events.push(s),
    },
    () => {},
    (s) => events.push(`final:${s}`),
  )
  const base = { type: 'outbound.message', clientMessageId: 'id', peer: { id: 'peer' } }
  let frameSeq = 0
  function delta(text: string, isFinal = false) {
    collect({ ...base, blocks: [{ kind: 'text', text }], frameSeq: ++frameSeq, isFinal })
  }
  collect({ type: 'sys.relay_ready' })
  collect({ ...base, clientMessageId: 'other', blocks: [{ kind: 'text', text: 'wrong' }] })
  collect({
    ...base,
    blocks: [
      { kind: 'thinking', text: 'secret' },
      { kind: 'text', parentToolUseId: 'child', text: 'nested' },
    ],
  })
  delta('先查一下')
  collect({ ...base, frameSeq, blocks: [{ kind: 'text', text: 'dupe' }] })
  collect({ ...base, blocks: [{ kind: 'tool_use', inputJson: { secret: true } }] })
  assert.deepEqual(events, ['先查一下', ''])
  delta('答案')
  for (const piece of [
    '\n\x60',
    '\x60\x60op',
    'enu',
    'i\nroot = 9',
    '\x60\x60',
    '\x60\n',
    '\x60\x60\x60u',
    'i\n{"type":"next"}',
  ])
    delta(piece)
  assert.ok(events.slice(2).every((s) => s === '答案'))
  delta('\x60\x60\x60\n结束', true)
  delta('late')
  delta('late', true)
  assert.equal(events.at(-1), 'final:答案\n\n结束')
  assert.equal(events.filter((s) => s.startsWith('final:')).length, 1)
})

test('short answers send once; coalesced previews are serial and settle before the authoritative final', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { opts, message, events } = setup()
  await replyTurn(opts, message, async (preview) => {
    preview!('短')
    return '短句'
  })
  assert.deepEqual(events, ['normal:短句'])
  let release!: () => void
  const ack = new Promise<void>((resolve) => {
    release = resolve
  })
  let end!: (s: string) => void
  const dispatch = new Promise<string>((resolve) => {
    end = resolve
  })
  const task = replyTurn(
    opts,
    {
      ...message,
      stream: async (s, final) => {
        await message.stream!(s, final)
        if (!final) await ack
      },
    },
    async (preview) => {
      preview!('第')
      preview!('第一段')
      t.mock.timers.tick(350)
      await settle()
      preview!('第一段，第二段')
      t.mock.timers.tick(4000)
      return dispatch
    },
  )
  await settle()
  assert.deepEqual(events, ['normal:短句', 'preview:第一段'])
  end('完整正文')
  await settle()
  assert.equal(events.length, 2)
  release()
  assert.equal(await task, true)
  t.mock.timers.tick(5000)
  assert.deepEqual(events, ['normal:短句', 'preview:第一段', 'final:完整正文'])
})

test('first denial, mid-stream rejection, final failure and revocation have distinct outcomes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const failure of ['first', 'edit', 'final', 'revoked', 'aborted']) {
    const { opts, controller, events, message } = setup()
    let valid = true
    opts.current = async () => valid && !controller.signal.aborted
    const ok = await replyTurn(
      opts,
      {
        ...message,
        stream: async (s, final) => {
          if (
            failure === 'first' ||
            (failure === 'edit' && s === 'B') ||
            (failure === 'final' && final)
          )
            throw new Error('unavailable')
          await message.stream!(s, final)
        },
      },
      async (preview) => {
        preview!('A')
        t.mock.timers.tick(350)
        await settle()
        if (failure === 'revoked') valid = false
        if (failure === 'aborted') controller.abort()
        preview!('B')
        t.mock.timers.tick(2200)
        await settle()
        return 'C'
      },
    )
    const expected: Record<string, string[]> = {
      first: ['normal:C'],
      edit: ['preview:A', 'final:C'],
      final: ['preview:A', 'preview:B', 'normal:C'],
      revoked: ['preview:A'],
      aborted: ['preview:A'],
    }
    assert.deepEqual(events, expected[failure], failure)
    assert.equal(ok, !['revoked', 'aborted'].includes(failure))
  }
})

test('WeChat typing refreshes, stops without extra messages; QQ never gets a placeholder', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { opts, message, events } = setup('wechat')
  message.typing = async (active) => void events.push(`typing:${active}`)
  const run = async () => {
    t.mock.timers.tick(700)
    await settle()
    t.mock.timers.tick(5000)
    await settle()
    return 'answer'
  }
  await replyTurn(opts, { ...message, stream: undefined }, run)
  await settle()
  assert.deepEqual(events, ['typing:true', 'typing:true', 'typing:false', 'normal:answer'])
  events.length = 0
  await replyTurn({ ...opts, platform: 'qq' }, message, run)
  assert.deepEqual(events, ['typing:true', 'normal:answer'])
})

test('replaceable card shows one quiet status; quota cap preserves a Unicode-safe prefix', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { opts, events, message } = setup('feishu')
  const long = '🌟'.repeat(4100)
  await replyTurn(opts, message, async (preview) => {
    t.mock.timers.tick(3000)
    t.mock.timers.tick(350)
    await settle()
    preview!(long)
    t.mock.timers.tick(1200)
    await settle()
    return long
  })
  assert.deepEqual(events, [
    'preview:正在处理…',
    `preview:${'🌟'.repeat(3970)}`,
    `final:${'🌟'.repeat(3970)}…（完整结果请在从简查看）`,
  ])
})

test('per-channel budgets keep longer supported answers and respect QQ prefix and WeCom edit pacing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const long = '答'.repeat(1500)
  for (const p of ['qq', 'wecom'] as const) {
    const { opts, events, message } = setup(p)
    await replyTurn(opts, message, async (preview) => {
      preview!(long.slice(0, 1200))
      t.mock.timers.tick(350)
      await settle()
      preview!(long.slice(0, 1250))
      t.mock.timers.tick(1200)
      await settle()
      assert.equal(events.length, 1)
      return long
    })
    if (p === 'wecom') assert.equal(events[1], `final:${long}`)
    else {
      assert.ok(events[1]!.slice(6).startsWith(events[0]!.slice(8)))
      assert.match(events[1]!, /完整结果/)
    }
  }
})

test('verified ingress to bridge: private status snapshot, no preview before pairing, pause fences late output', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { events, message } = setup()
  const row = {
    uid: '7',
    platform: 'wecom',
    agent: 'main',
    model: 'example',
    verified_at: new Date(),
    revision: '78b5b8ba-e141-4209-8420-937fcb413da8',
    paused: false,
    expires_at: null,
  } as Row
  const rows = [
    row,
    { ...row, platform: 'qq', paused: true },
    { ...row, platform: 'wechat', verified_at: null },
    { ...row, platform: 'feishu', uid: '8' },
  ]
  let channel!: Channel
  let replies = 0
  const store = {
    current: async () => !row.paused,
    mutate: async () => {
      row.paused = true
      return true
    },
    list: async (uid?: string) => rows.filter((r) => !uid || r.uid === uid),
    replied: async () => {
      replies++
    },
  } as unknown as ChatStore
  const dispatch = createPersonalChatDispatch({
    storage: {
      verifyClientSessionOwnership: async () => 'owner',
      upsertClientSession: async () => assert.fail('existing session'),
    },
    assistantBridge: {
      handleInbound: async (request) => ({ kind: 'turn', request }),
      invalidate() {},
    },
    getBridge: () => ({
      pairedTurn: async (turn) => {
        assert.deepEqual(turn.source, { platform: 'wecom', group: false })
        turn.onPreview!('预览')
        t.mock.timers.tick(350)
        await settle()
        await hub.change('7', 'wecom', {
          action: 'pause',
          revision: row.revision,
          model: '',
          agent: '',
          group: false,
          id: '',
          secret: '',
        })
        turn.onPreview!('已撤回')
        return '已撤回'
      },
    }),
  })
  const run: Adapter = (c) => {
    c.state('online')
    return new Promise((resolve) => c.signal.addEventListener('abort', () => resolve()))
  }
  const hub = new ChatHub(
    store,
    dispatch,
    undefined,
    {
      wecom: (c) => {
        channel = c
        return run(c)
      },
      wechat: run,
      qq: run,
      feishu: run,
      dingtalk: run,
    },
    () => ({ id: 'bot', secret: 'never echo', sender: 'owner' }),
  )
  assert.equal(hub.channelStates('7'), undefined)
  await hub.start()
  try {
    assert.deepEqual(hub.channelStates('7'), { wecom: 'online', qq: 'paused' })
    assert.deepEqual(hub.channelStates('8'), { feishu: 'online' })
    assert.deepEqual(hub.channelStates('9'), {})
    await channel.deliver({ ...message, sender: 'other' })
    await channel.deliver(message)
    assert.deepEqual(hub.channelStates('7'), { wecom: 'paused', qq: 'paused' })
    assert.deepEqual(events, ['preview:预览'])
    assert.equal(replies, 0)
  } finally {
    hub.stop()
  }
  assert.equal(hub.channelStates('7'), undefined)
})
