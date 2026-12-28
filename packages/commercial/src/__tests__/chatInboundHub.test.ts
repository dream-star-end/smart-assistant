import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ChatHub, type ChatRequest } from '../chatApps/hub.js'
import {
  platforms,
  type Platform,
  type Incoming,
  type Adapter,
  type Channel,
  type InboundMedia,
} from '../chatApps/protocol.js'
import type { ChatStore, Row } from '../chatApps/store.js'

const revision = '00000000-0000-0000-0000-000000000007'
const before: InboundMedia = {
  kind: 'image',
  filename: 'left.png',
  download: async () => Buffer.from('left'),
}
const missing: InboundMedia = {
  kind: 'image',
  download: async () => {
    throw Error('private-url')
  },
}
const after: InboundMedia = { kind: 'image', download: async () => Buffer.from('right') }
const voice = (name: string): InboundMedia => ({
  kind: 'file',
  filename: name,
  download: async () => Buffer.from(name),
})

async function harness(t: TestContext, platform: Platform) {
  const row = {
    uid: '7',
    revision,
    platform,
    verified_at: new Date(),
    agent: 'main',
    model: 'default',
    allow_group: ['wecom', 'feishu', 'dingtalk'].includes(platform),
  } as Row
  const store = {
    list: async () => [row],
    current: async () => true,
    replied: async () => {},
    expire: async () => {},
    mutate: async () => true,
  } as unknown as ChatStore
  const requests: ChatRequest[] = []
  const replies: string[] = []
  const saves: string[] = []
  const asr: string[] = []
  let connection!: Channel
  const hub = new ChatHub(
    store,
    async (input) => {
      requests.push(input)
      input.onPeer?.(input.peer)
      input.onSubmitted?.()
      return '已分析'
    },
    undefined,
    {
      [platform]: async (channel: Channel) => {
        connection = channel
        channel.state('online')
        await new Promise<void>((resolve) =>
          channel.signal.addEventListener('abort', () => resolve()),
        )
      },
    } as Record<Platform, Adapter>,
    () => ({ sender: 'owner', id: 'bot', secret: 'fixture' }),
    {
      save: async (_, item, content) => {
        saves.push(content.toString())
        const audio = item.filename?.endsWith('.wav')
        return {
          kind: audio || item.kind === 'voice' ? 'audio' : item.kind,
          filename: item.filename,
          url: `/api/media/${saves.length}`,
          mimeType: audio ? 'audio/wav' : undefined,
        }
      },
      open: async () => assert.fail('no outbound files'),
      transcribe: async (_, bytes) => {
        asr.push(bytes.toString())
        return '模拟转写'
      },
    },
  )
  await hub.start()
  t.after(() => hub.stop())
  let id = 0
  const send = (text: string, extra: Partial<Incoming> = {}) =>
    connection.deliver({
      id: String(++id),
      sender: 'owner',
      text,
      reply: async (body) => void replies.push(body),
      ...extra,
    })
  const settings = (agent: string, group: boolean) =>
    hub.change('7', platform, {
      action: 'settings',
      agent,
      group,
      id: '',
      secret: '',
      model: 'default',
      revision,
    })
  return { send, requests, replies, saves, asr, settings, hub }
}

for (const platform of platforms) {
  test(`${platform}: wait for the missing image, accept one explicit assignment, no duplicate inference or read`, async (t) => {
    const r = await harness(t, platform)
    await r.send('比较两张图', { media: [before, missing] })
    assert.equal(r.requests.length, 0)
    assert.match(r.replies[0]!, /第2件.*先分析/)
    assert.equal(r.hub.channelHealth('7')?.[platform]?.receive, 'failed')
    await r.send('补传第2件', { sender: 'unverified', media: [after] })
    assert.deepEqual(r.saves, ['left'])
    await r.send('补传第 2 件', { id: 'assigned', media: [after] })
    await r.send('补传第 2 件', { id: 'assigned', media: [after] })
    assert.deepEqual(r.saves, ['left', 'right'])
    assert.equal(r.requests.length, 1)
    assert.equal(r.requests[0]?.media?.length, 2)
    assert.match(r.requests[0]!.text, /比较两张图\[图1\]\[图2\]/)
    assert.equal(r.hub.channelHealth('7')?.[platform]?.receive, 'ok')
    assert.doesNotMatch(r.replies.join(''), /private-url/)
  })
}
test('A photo followed immediately by its slot number joins the held question once', async (t) => {
  const r = await harness(t, 'wecom')
  await r.send('比较两张图', { media: [before, missing] })
  await Promise.all([r.send('', { media: [after] }), r.send('补传第2件')])
  assert.equal(r.requests.length, 1)
  assert.match(r.requests[0]!.text, /比较两张图/)
  assert.deepEqual(r.saves, ['left', 'right'])
})
test('Resuming partial work is isolated to the assistant and group; a revoked group cannot reclaim held materials', async (t) => {
  const r = await harness(t, 'feishu')
  const group = 'room'
  await r.send('只翻译标题', { media: [before, missing] })
  await r.send('补传第2件', { group, media: [after] })
  assert.match(r.replies.at(-1)!, /没有待补/)
  await r.settings('other', true)
  await r.send('补传第2件', { media: [after] })
  assert.match(r.replies.at(-1)!, /没有待补/)
  await r.settings('main', true)
  await r.send('先分析')
  assert.equal(r.requests.length, 1)
  assert.equal(r.requests[0]?.hasContext, true)
  assert.equal(r.requests[0]?.media?.length, 1)
  assert.match(r.requests[0]!.text, /只翻译标题.*\n只分析已收到/)
  await r.send('对比群图', { group, media: [before, missing] })
  await r.settings('main', false)
  await r.settings('main', true)
  await r.send('补传第2件', { group, media: [after] })
  assert.match(r.replies.at(-1)!, /没有待补/)
  assert.equal(r.requests.length, 1)
  assert.deepEqual(r.saves, ['left', 'left'])
})
test('The hub defaults multi-recording ASR to all targets; a quoted command cannot extend permission to its attachment', async (t) => {
  const r = await harness(t, 'feishu')
  const clips = [voice('one.wav'), voice('two.wav')]
  await r.send('请转写这段录音', { media: clips })
  assert.equal(r.requests.length, 1)
  assert.deepEqual(r.asr, ['one.wav', 'two.wav'])
  await r.send('请转写这段录音，不用总结', {
    media: [clips[0]!],
    loadQuote: async () => ({ text: '转写全部录音', media: [clips[1]!] }),
  })
  assert.deepEqual(r.asr, ['one.wav', 'two.wav', 'one.wav'])
  assert.match(r.requests[1]!.text, /模拟转写.*\n.*仅作上下文/s)
})
