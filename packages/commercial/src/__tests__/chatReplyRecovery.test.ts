import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WebSocket } from 'ws'
import { createChatTasks } from '../bootstrap/chatTasks.js'
import { previewPage, replyPage } from '../chatApps/chatPages.js'
import type { Channel, Incoming } from '../chatApps/protocol.js'
import { ReplyDisconnected, ReplyOutcomeUnknown } from '../chatApps/replyOutcome.js'
import { replyTurn } from '../chatApps/replyTurn.js'
import { type stream, wecom } from '../chatApps/stream.js'
import { answerLimit, channelAnswer, visibleText } from '../ws/bridge/pairedAnswer.js'
import { collectAnswer } from '../ws/bridge/pairedTurn.js'

const settle = () => new Promise<void>((done) => setImmediate(done))
const current = async () => true
const target = {
  uid: '7',
  peer: `im${'a'.repeat(28)}`,
  message: `im-${'b'.repeat(32)}`,
  group: false,
}
const card = (body: object) => ['\x60\x60\x60ui', JSON.stringify(body), '\x60\x60\x60'].join('\n')

function liveAnswer(raw: string) {
  let text = ''
  let files: string[] = []
  const receive = collectAnswer(
    {
      ...target,
      uid: 7n,
      model: 'model',
      text: 'question',
      agent: 'main',
      signal: new AbortController().signal,
      current,
      onFiles(paths) {
        files = paths
      },
    },
    () => {},
    (answer) => {
      text = answer
    },
  )
  receive({ type: 'sys.relay_ready' })
  const frame = {
    type: 'outbound.message',
    peer: { id: target.peer },
    clientMessageId: target.message,
  }
  receive({ ...frame, blocks: [{ kind: 'text', text: raw.slice(0, 64000) }] })
  receive({ ...frame, blocks: [{ kind: 'text', text: raw.slice(64000) }], isFinal: true })
  return { text, files }
}

async function recall(raw: string, materialized: boolean) {
  const tasks = createChatTasks(
    { env: {} },
    {
      verify: async () => 'owner',
      load: async () => ({
        status: 'terminal',
        outcome: 'completed',
        anchor: 'a',
        ordinal: 0,
        tape: 't',
        sha: 'sha',
        body: materialized ? undefined : raw,
      }),
      payload: async () => {
        const payload = Buffer.from(JSON.stringify({ id: 'a', role: 'assistant', text: raw }))
        return {
          payload,
          totalBytes: payload.length,
          offset: 0,
          msgId: 'a',
          role: 'assistant',
          contentSha256: 'content',
          tapeSha256: 'sha',
        }
      },
    },
  )
  const result = await tasks.read(target)
  assert.equal(result.state, 'completed')
  return { text: result.text, files: result.files ?? [] }
}

test('cards render once, project only public cells and never turn a UI field into a file or action', async () => {
  const path = '/home/agent/.openclaude/generated/不要发送.pdf'
  const raw = [
    '价格对比如下',
    card({
      type: 'table',
      columns: ['型号', { label: '价格', unit: '元' }],
      rows: [
        ['A', 0],
        ['B', 85],
      ],
    }),
    card({ type: 'steps', items: [{ title: '确认型号', detail: '选 B', command: 'hidden' }] }),
    card({
      type: 'kv',
      items: [
        { label: '可用', value: false },
        { label: '本地', value: path },
      ],
    }),
    card({ type: 'next', text: 'hidden \x60\x60\x60 more' }),
    card({ type: 'form', fields: [{ label: 'hidden' }], submit: 'hidden' }),
    '\x60\x60\x60openui\nroot = Hidden()\n\x60\x60\x60',
    '结束',
  ].join('\n')
  const result = liveAnswer(raw)
  assert.match(result.text, /型号：A · 价格\/元：0/)
  assert.match(result.text, /型号：B · 价格\/元：85/)
  assert.match(result.text, /1\. 确认型号 · 选 B/)
  assert.match(result.text, /可用：否/)
  assert.equal(result.text.match(/互动内容/g)?.length, 1)
  assert.doesNotMatch(result.text, /hidden|openclaude|home\/agent|不要发送|submit|\x60|root =|[{]/i)
  assert.deepEqual(result.files, [])
  assert.deepEqual(await recall(raw, false), result)
  assert.equal(visibleText(raw, false), '价格对比如下')
  assert.deepEqual(channelAnswer(`${raw}\n\x60\x60\x60ui\n{"type":"next","text":"secret`), result)
})

test('over 64000 characters: live, visible head and complete tape retain conclusion and manifest', async () => {
  const path = '/home/agent/.openclaude/generated/结论.pdf'
  const raw = [
    `开头：${'🌟'.repeat(32000)}`,
    '结论：报价 B 更优。',
    card({ type: 'deliverables', items: [{ path }] }),
    card({ type: 'next', text: 'hidden' }),
  ].join('\n')
  const result = liveAnswer(raw)
  assert.ok(result.text.length <= 64000)
  assert.match(result.text, /^【末段摘录】结论：报价 B 更优。.*开头：.*省略.*结论：报价 B 更优。$/s)
  const preview = previewPage(visibleText(raw, false), 'qq')
  const first = replyPage(channelAnswer(raw, true).text, '', 'qq', preview, true)
  assert.ok(first.text.startsWith(preview))
  assert.match(first.text, /【末段摘录】结论：报价 B 更优。/)
  assert.equal(Array.from(first.text).length <= 1000, true)
  assert.doesNotMatch(result.text, /[\uD800-\uDFFF]|hidden|openclaude/u)
  assert.deepEqual(result.files, [path])
  assert.deepEqual(await recall(raw, true), result)
  assert.deepEqual(await recall(raw, false), result)
  const huge = liveAnswer(`正文\n\x60\x60\x60ui\n{"type":"next","text":"${'x'.repeat(answerLimit)}`)
  assert.match(huge.text, /^正文\n（结果过长/)
  assert.deepEqual(huge.files, [])
})

function wecomChat() {
  const events: Incoming[] = []
  const controller = new AbortController()
  const channel: Channel = {
    bot: { sender: 'owner', id: 'bot', secret: 'test-only' },
    signal: controller.signal,
    state() {},
    notify() {},
    cursor: async () => {},
    deliver: async (m) => {
      events.push(m)
    },
  }
  async function connect(authenticated = true) {
    const sent: { cmd: string; headers: { req_id: string }; body: Record<string, unknown> }[] = []
    const ws = {
      readyState: 1,
      send: (packet: string) => sent.push(JSON.parse(packet)),
    } as unknown as WebSocket
    let handler!: ReturnType<Parameters<typeof stream>[3]>
    await wecom(channel, async (_channel, _url, _domain, start) => {
      handler = start(() => {})
      handler.open?.(ws)
    })
    const receive = (msg: object) => handler.message(ws, Buffer.from(JSON.stringify(msg)))
    const ack = (errcode = 0) => receive({ headers: sent.at(-1)!.headers, errcode })
    if (authenticated) ack()
    return {
      sent,
      ack,
      end: () => handler.cleanup!(),
      inbound(group: boolean) {
        receive({
          cmd: 'aibot_msg_callback',
          headers: { req_id: 'callback' },
          body: {
            msgid: 'msg',
            from: { userid: 'owner' },
            chattype: group ? 'group' : 'single',
            chatid: 'room',
            text: { content: 'hi' },
          },
        })
        return events.at(-1)!
      },
    }
  }
  return { connect, channel, controller }
}

test('WeCom: only an authenticated replacement of the same binding can receive the unsent terminal text', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const group of [false, true]) {
    const { connect, channel } = wecomChat()
    const before = await connect()
    const m = before.inbound(group)
    let after!: typeof before
    const send = replyTurn(
      { platform: 'wecom', signal: channel.signal, current },
      m,
      async (preview) => {
        preview!('预览')
        t.mock.timers.tick(350)
        await settle()
        before.ack()
        await settle()
        before.end()
        after = await connect(false)
        await assert.rejects(m.reply('not authenticated'), ReplyDisconnected)
        after.ack()
        return '终稿'
      },
    )
    await settle()
    await settle()
    await settle()
    assert.equal(before.sent.length, 2)
    assert.equal(after.sent.length, 2)
    assert.equal(after.sent[1]?.cmd, 'aibot_send_msg')
    assert.deepEqual(after.sent[1]?.body, {
      chatid: group ? 'room' : 'owner',
      chat_type: group ? 2 : 1,
      msgtype: 'markdown',
      markdown: { content: '终稿' },
    })
    after.ack()
    assert.equal(await send, true)
    channel.bot.sender = 'someone-else'
    await assert.rejects(m.reply('changed binding'), ReplyDisconnected)
    assert.equal(after.sent.length, 2)
  }
})

test('WeCom: missing terminal ACK must not duplicate or commit, including reconnect and timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const reason of ['disconnected', 'timeout']) {
    const { connect, channel } = wecomChat()
    const before = await connect()
    let committed = false
    const send = replyTurn(
      {
        platform: 'wecom',
        signal: channel.signal,
        current,
        onRemaining() {
          committed = true
        },
      },
      before.inbound(true),
      async (preview) => {
        preview!('预览')
        t.mock.timers.tick(350)
        await settle()
        before.ack()
        await settle()
        return '最终'
      },
    )
    await settle()
    await settle()
    await settle()
    assert.equal(before.sent.length, 3)
    assert.equal(before.sent[2]!.cmd, 'aibot_respond_msg')
    const rejected = assert.rejects(
      send,
      (e) => e instanceof ReplyOutcomeUnknown && e.reason === reason,
    )
    if (reason === 'timeout') t.mock.timers.tick(5000)
    else before.end()
    const after = await connect()
    await rejected
    assert.equal(after.sent.length, 1)
    assert.equal(before.sent.length, 3)
    assert.equal(committed, false)
  }
})

test('WeChat: one progress receipt only on long waits with a known missing ticket, not an uncertain START', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const mode of ['short', 'missing', 'working', 'unknown', 'revoked']) {
    const events: string[] = []
    let valid = true
    const message: Incoming = {
      id: 'm',
      sender: 'owner',
      text: 'question',
      typing: async (active) => {
        if (active && mode === 'unknown') throw new Error('no ACK')
        if (active && mode !== 'working') return false as const
      },
      progress: async () => {
        events.push('progress')
      },
      reply: async () => {
        events.push('final')
      },
    }
    await replyTurn(
      {
        platform: 'wechat',
        signal: new AbortController().signal,
        current: async () => valid,
      },
      message,
      async () => {
        t.mock.timers.tick(700)
        await settle()
        if (mode === 'revoked') valid = false
        if (mode !== 'short') {
          t.mock.timers.tick(11300)
          await settle()
          t.mock.timers.tick(30000)
          await settle()
        }
        return 'answer'
      },
    )
    t.mock.timers.tick(30000)
    await settle()
    assert.deepEqual(
      events,
      mode === 'revoked' ? [] : mode === 'missing' ? ['progress', 'final'] : ['final'],
      mode,
    )
  }
})

test('an excerpt is never inferred from a quote, code sample or an incomplete or oversize conclusion', () => {
  const before = `${'正文'.repeat(32500)}\n`
  for (const last of [
    '> 结论：引用',
    '> 引用内容\n结论：引用的后续',
    '\x60\x60\x60text\n结论：示例',
    '~~~text\n结论：示例',
    '    结论：缩进代码',
    `结论：${'字'.repeat(300)}`,
    '结论：前一次判断\n以上信息有误。',
    '普通结尾',
  ]) {
    const { text } = channelAnswer(before + last)
    assert.ok(text.startsWith('正文'))
    assert.doesNotMatch(text, /【末段摘录】/)
    assert.ok(text.endsWith(last))
  }
})

test('a tail excerpt cannot hide an error or create a partial URL from an overlong link', () => {
  const path = '/home/agent/.openclaude/generated/blocked.pdf'
  const raw = [
    '正文',
    `https://example.invalid/${'hidden'.repeat(12000)}`,
    '结论：末行',
    card({ type: 'deliverables', items: [{ path }] }),
  ].join('\n')
  const { text } = channelAnswer(raw)
  assert.doesNotMatch(text, /hidden|https/)
  assert.match(text, /【末段摘录】结论：末行/)
  assert.deepEqual(liveAnswer(`[error] ${raw}`), {
    text: '任务中断，请在从简查看详情。',
    files: [],
  })
})

test('staticCard preserves normal code/comparisons/URLs and renders draft/citations/runbook while fencing host paths', () => {
  const raw = [
    card({
      type: 'table',
      columns: ['节点', '延迟', '文档'],
      rows: [['`v3-dev-sg`', 'P99 < 50ms', 'https://docs.example.org/status']],
    }),
    card({ type: 'draft', title: '公告草稿', body: '今日 18:00 完成升级。' }),
    card({
      type: 'citations',
      items: [{ title: '发布规范', url: 'https://docs.example.org/release', note: '主干流程' }],
    }),
    card({
      type: 'runbook',
      title: '巡检步骤',
      steps: [{ title: '查看状态', command: 'systemctl status openclaude' }],
    }),
  ].join('\n')
  const { text } = channelAnswer(raw)
  assert.match(text, /节点：v3-dev-sg · 延迟：P99 < 50ms · 文档：https:\/\/docs\.example\.org\/status/)
  assert.match(text, /公告草稿\n今日 18:00 完成升级。/)
  assert.match(text, /发布规范 · https:\/\/docs\.example\.org\/release · 主干流程/)
  assert.match(text, /1\. 查看状态 · systemctl status openclaude/)
  assert.doesNotMatch(text, /互动内容/)
})

test('collectAnswer surfaces mapped error codes and safe Chinese reasons without leaking internals', () => {
  const sendErr = (frame: Record<string, unknown>) => {
    let reply = ''
    const receive = collectAnswer(
      {
        ...target,
        uid: 7n,
        model: 'model',
        text: 'q',
        agent: 'main',
        signal: new AbortController().signal,
        current,
      },
      () => {},
      (text) => {
        reply = text
      },
    )
    receive({ type: 'sys.relay_ready' })
    receive(frame)
    return reply
  }
  assert.equal(
    sendErr({
      type: 'outbound.error',
      peer: { id: target.peer },
      clientMessageId: target.message,
      errorCode: 'QUOTA_EXCEEDED',
    }),
    '本次任务未完成：当前模型配额已用尽，请稍后重试或切换模型。',
  )
  assert.equal(
    sendErr({
      type: 'error',
      clientMessageId: target.message,
      errorCode: 'INSUFFICIENT_BALANCE',
    }),
    '消息未能送达：账户余额不足，请充值后重试。',
  )
  assert.equal(
    liveAnswer('[error] 模型响应超时，请稍后重试。').text,
    '任务中断：模型响应超时，请稍后重试。',
  )
  assert.equal(
    liveAnswer('[error] Error: ECONNREFUSED 127.0.0.1:5432').text,
    '任务中断，请在从简查看详情。',
  )
})
