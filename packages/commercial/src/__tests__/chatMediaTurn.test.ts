import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { createPersonalChatDispatch } from '../bootstrap/personalChatApps.js'
import { ChatHub, matchIncoming } from '../chatApps/hub.js'
import { createAssistantChatBridge } from '../chatApps/assistantBridge.js'
import { LinkOnly, type MediaServices } from '../chatApps/mediaStore.js'
import {
  platforms,
  type Adapter,
  type Channel,
  type Incoming,
  type InboundMedia,
  type Platform,
} from '../chatApps/protocol.js'
import type { ChatStore, Row } from '../chatApps/store.js'
import { collectAnswer, type PairedTurn } from '../ws/bridge/pairedTurn.js'
import { channelPreview, extractArtifacts } from '../chatApps/sendMedia.js'

const dir = '/home/agent/.openclaude/generated/'
const png = {
  kind: 'image',
  filename: '截图.png',
  download: async () => Buffer.from('png'),
} satisfies InboundMedia
const doc = {
  kind: 'file',
  filename: '会议 纪要.pdf',
  download: async () => Buffer.from('pdf'),
} satisfies InboundMedia
const voice = {
  kind: 'voice',
  filename: 'voice.ogg',
  download: async () => Buffer.from('OggS'),
} satisfies InboundMedia
const primary = 'web-assistant-user-7'
const card = (name: string, type = 'deliverables') =>
  `\x60\x60\x60ui\n${JSON.stringify({ type, items: [{ path: dir + name }] })}\n\x60\x60\x60`

async function rig(t: TestContext, platform: Platform = 'feishu') {
  const row = {
    uid: '7',
    agent: 'main',
    platform,
    model: 'model-a',
    revision: 'rev1',
    verified_at: new Date(),
    allow_group: true,
  } as Row
  const state = { valid: true, answer: '收到。', asr: 0, reads: 0, content: 'output' }
  const store = {
    list: async () => [row],
    current: async () => state.valid,
    replied: async () => {},
  } as unknown as ChatStore
  const received: PairedTurn[] = []
  const replies: string[] = []
  const native: string[] = []
  const links: Parameters<NonNullable<MediaServices['link']>>[0][] = []
  let channel!: Channel
  const deps: MediaServices = {
    async save(uid, item) {
      state.reads++
      assert.equal(uid, '7')
      return {
        kind: item.kind === 'voice' ? 'audio' : item.kind,
        filename: item.filename,
        url: `/api/media/test.${item.filename!.split('.').pop()}`,
      }
    },
    async open(_uid, file) {
      if (file.filename === 'too-big.zip') throw new LinkOnly()
      if (file.filename === 'old.pdf') throw new Error('unverified')
      return {
        filename: file.filename,
        kind: 'file',
        mimeType: 'application/pdf',
        content: Buffer.from(state.content),
      }
    },
    async link(info) {
      links.push(info)
      return `https://example.invalid/?delivery=${'b'.repeat(32)}`
    },
    async transcribe() {
      state.asr++
      return '语音内容'
    },
  }
  const dispatch = createPersonalChatDispatch({
    assistantBridge: {
      invalidate() {},
      handleInbound: async (input) => ({
        kind: 'turn',
        request: { ...input, peer: input.group ? input.peer : primary },
      }),
    },
    storage: {
      verifyClientSessionOwnership: async () => 'owner' as const,
      upsertClientSession: async () => {
        throw new Error()
      },
    },
    getBridge: () => ({
      pairedTurn: async (turn) => {
        received.push(turn)
        return new Promise<string>((resolve) => {
          const cb = collectAnswer(turn, () => {}, resolve)
          cb({ type: 'sys.relay_ready' })
          const frame = {
            type: 'outbound.message',
            clientMessageId: turn.message,
            peer: { id: turn.peer },
          }
          cb({
            ...frame,
            blocks: [{ kind: 'text', text: card('draft.pdf') }, { kind: 'tool_use' }],
          })
          cb({ ...frame, isFinal: true, blocks: [{ kind: 'text', text: state.answer }] })
        })
      },
    }),
  })
  const hub = new ChatHub(
    store,
    dispatch,
    undefined,
    {
      [platform]: async (c: Channel) => {
        channel = c
        c.state('online')
        await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()))
      },
    } as Record<Platform, Adapter>,
    () => ({ id: 'bot', secret: 'fixture', sender: 'owner' }),
    deps,
  )
  await hub.start()
  t.after(() => hub.stop())
  let id = 0
  const send = (extra: Partial<Incoming>) =>
    channel.deliver({
      id: String(++id),
      sender: 'owner',
      text: '',
      reply: async (value) => void replies.push(value),
      sendMedia: async (file) => void native.push(file.filename),
      ...extra,
    })
  return { row, received, replies, native, links, state, send }
}

for (const platform of platforms) {
  test(`${platform}: paired image and document without captions, quoted mixed turn and native results`, async (t) => {
    const { send, received, replies, state, native } = await rig(t, platform)
    await send({ media: [png] })
    await send({ media: [doc] })
    assert.match(received[0]!.text, /图片/)
    assert.equal(received[1]!.media?.[0]?.filename, '会议 纪要.pdf')
    state.answer = `已整理。\n${dir}结果.pdf\n${card('结果.pdf')}\n${card('hidden.pdf', 'next')}`
    await send({
      text: '对照一下',
      media: [doc, png],
      loadQuote: async () => ({ text: '引用的说明', media: [png] }),
    })
    const mixed = received[2]!
    assert.match(mixed.text, /对照一下.*\n.*仅作上下文.*引用的说明/)
    assert.deepEqual(
      mixed.media?.map((i) => i.kind),
      ['file', 'image', 'image'],
    )
    assert.ok(mixed.media?.every((i) => i.url?.startsWith('/api/media/') && !i.base64))
    assert.deepEqual(native, ['结果.pdf'])
    assert.match(replies[2]!, /已发送1个附件/)
    assert.doesNotMatch(replies.join(''), /openclaude|hidden|draft|deliverables|请先发送文字/)
    state.answer = card('卡片结果.pdf')
    await send({ text: '再做一份' })
    assert.equal(native.at(-1), '卡片结果.pdf')
    assert.doesNotMatch(replies.at(-1)!, /请打开/)
  })
}

test('split album callbacks queue without losing targets; ordinary commands do not wait behind a file', async (t) => {
  const { send, state, replies, received } = await rig(t, 'wecom')
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = send({
    media: [
      {
        ...doc,
        download: async () => {
          await blocked
          return Buffer.from('doc')
        },
      },
    ],
  })
  const album = send({
    media: [png],
    reply: async (text) => {
      replies.push(`second:${text}`)
    },
  })
  await send({ text: '确认' })
  assert.equal(state.reads, 0)
  assert.match(replies[0]!, /稍后再发/)
  release()
  await Promise.all([first, album])
  assert.deepEqual(
    received.map((request) => request.media?.[0]?.kind),
    ['file', 'image'],
  )
  assert.deepEqual(replies.slice(1), ['收到。', 'second:收到。'])
})

test('unpaired, unauthorized, duplicate, revoked during download: no quote, storage, ASR or send leaks', async (t) => {
  const { state, send, received, row, replies } = await rig(t)
  const event = { sender: 'owner', id: 'media', text: 'code', reply: async () => {}, media: [doc] }
  assert.equal(
    matchIncoming(
      { id: 'a', secret: 'b', challenge: 'code' },
      { ...row, verified_at: null },
      event,
    ),
    false,
  )
  let reads = 0
  const loadQuote = async () => {
    reads++
    return { text: 'quote' }
  }
  await send({ sender: 'stranger', loadQuote })
  row.allow_group = false
  await send({ group: 'blocked', loadQuote })
  assert.equal(reads, 0)
  await send({ id: 'unique', text: 'hello' })
  await send({ id: 'unique', loadQuote })
  await send({
    media: [
      {
        ...voice,
        download: async () => {
          state.valid = false
          return Buffer.from('revoked')
        },
      },
    ],
  })
  assert.deepEqual(
    [received.length, replies.length, state.reads, state.asr, reads],
    [1, 1, 0, 0, 0],
  )
})

test('read retries exactly once; oversize is refused before download; never ask a model to invent missing content', async (t) => {
  const { send, replies, received, state } = await rig(t)
  let calls = 0
  const large = {
    ...png,
    size: 10 * 1024 * 1024 + 1,
    download: async () => {
      calls++
      return Buffer.alloc(0)
    },
  }
  await send({ media: [large], text: '描述此图' })
  assert.match(replies[0]!, /10MB/)
  assert.equal(calls, 0)
  assert.equal(received.length, 0)
  await send({
    media: [
      {
        ...doc,
        download: async () => {
          if (!calls++) throw new TypeError('network')
          return Buffer.from('ok')
        },
      },
      large,
      png,
      png,
      png,
      png,
    ],
  })
  assert.equal(calls, 2)
  assert.equal(state.reads, 4)
  assert.match(received[0]!.text, /仅依据实际收到/)
  assert.match(replies[1]!, /最多接收5个.*第2个附件/)
  await send({
    media: [
      {
        ...doc,
        download: async () => {
          throw new Error('secret-url')
        },
      },
    ],
  })
  assert.equal(received.length, 1)
  assert.doesNotMatch(replies.at(-1)!, /secret-url/)
})

test('voice uses supplied ASR, then the bounded transcriber; quote stays context, no quick confirmation', async (t) => {
  const { send, received, state } = await rig(t)
  await send({
    media: [{ ...voice, voiceText: '确认' }, voice],
    loadQuote: async () => ({ media: [{ ...voice, voiceText: '取消' }] }),
  })
  assert.equal(state.asr, 1)
  assert.match(received[0]!.text, /\[语音转写\] 确认.*\n.*语音内容.*\n.*引用语音，仅作上下文.*取消/)
  let calls = 0
  const bridge = createAssistantChatBridge({
    requestContainer: async () => {
      calls++
      throw new Error()
    },
  })
  bridge.setSyncEnabled('7', false)
  const out = await bridge.handleInbound({ ...received[0]!, uid: '7', text: '确认', title: 't' })
  assert.equal(out.kind, 'turn')
  assert.equal(calls, 0)
})

test('private overflow uses routed peer, preserves download URL on long answers, retry sends only missing files without a new model turn', async (t) => {
  const { send, replies, state, links, native, received } = await rig(t, 'qq')
  state.answer = `${'长'.repeat(1250)}\n${dir}甲.pdf\n${dir}乙.pdf\n${dir}too-big.zip`
  await send({ text: '给我文件' })
  assert.deepEqual(native, ['甲.pdf'])
  assert.deepEqual(
    links[0]!.files.map((x) => x.filename),
    ['乙.pdf', 'too-big.zip'],
  )
  assert.equal(links[0]!.peer, primary)
  assert.match(replies[0]!, /24小时.*\nhttps:.*delivery=b{32}/)
  assert.ok(Array.from(replies[0]!).length <= 1000)
  await send({ text: '重发附件' })
  await send({ text: '重发附件' })
  assert.deepEqual(native, ['甲.pdf', '乙.pdf'])
  assert.equal(received.length, 1)
  assert.match(replies.at(-1)!, /没有待重发/)
})

test('group and private retries stay separate, no private links; never resend changed content or stale outputs', async (t) => {
  const { send, replies, native, state, links } = await rig(t)
  let attempts = 0
  state.answer = `${dir}一.pdf\n${dir}old.pdf`
  await send({
    text: '导出',
    group: 'a',
    sendMedia: async () => {
      attempts++
      throw new Error('ambiguous')
    },
  })
  assert.equal(attempts, 1)
  assert.equal(links.length, 0)
  assert.match(replies[0]!, /发起人/)
  await send({ text: '重发附件', group: 'b' })
  await send({ text: '重发附件' })
  state.content = 'changed'
  await send({ text: '重发附件', group: 'a' })
  assert.equal(native.length, 0)
  assert.match(replies.at(-1)!, /未能核实/)
})

test('split paths never stream; safe generated references (including subdirs) qualify, not code, hidden paths, traversal or other roots', () => {
  for (let i = 1; i <= dir.length; i++)
    assert.equal(channelPreview(`文件：${dir.slice(0, i)}`), '文件：')
  const text = `[下载](${dir}中文 汇报.v2.pdf)\n\`${dir}中文 汇报.v2.pdf\`\n\x60\x60\x60sh\ncat ${dir}example.png\n\x60\x60\x60\n${dir}../other.pdf\n${dir}.hidden/skip.png\n${dir}foo/bar.png\n> ${dir}quoted.png\n/home/agent/.openclaude/uploads/raw.png`
  const result = extractArtifacts(text, [])
  assert.deepEqual(
    result.files.map((x) => x.filename),
    ['中文 汇报.v2.pdf', 'bar.png'],
  )
  assert.doesNotMatch(result.text, /\/home\/agent/)
})
