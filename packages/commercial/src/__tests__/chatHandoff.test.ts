import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { ChatHub, type ChatRequest } from '../chatApps/hub.js'
import { createAssistantChatBridge } from '../chatApps/assistantBridge.js'
import type { Adapter, Channel, Incoming, Platform } from '../chatApps/protocol.js'
import type { ChatStore, Row } from '../chatApps/store.js'
import { ReplyOutcomeUnknown } from '../chatApps/replyOutcome.js'
import { AssistantPush } from '../chatApps/assistantPush.js'
import { webTaskNotice } from '../chatApps/webNotices.js'

const flush = () => new Promise<void>((resolve) => setImmediate(resolve))
function deferred() {
  let done!: () => void
  return {
    ready: new Promise<void>((ok) => {
      done = ok
    }),
    release: () => done(),
  }
}

async function setup(
  t: TestContext,
  options: {
    pending?: boolean
    commit?: () => Promise<void>
    dispatch?: (input: ChatRequest) => Promise<string>
    runtime?: ConstructorParameters<typeof ChatHub>[6]
    store?: Partial<ChatStore>
  } = {},
) {
  const sent: string[] = []
  const push: string[] = []
  const asks: ChatRequest[] = []
  let channel!: Channel
  let row = {
    uid: '7',
    platform: 'qq',
    model: 'test',
    agent: 'writer',
    revision: 'b'.repeat(36),
    verified_at: options.pending ? null : new Date(),
    notify: true,
    allow_group: true,
  } as Row
  const hub = new ChatHub(
    {
      list: async () => [row],
      current: async () => true,
      expire: async () => {},
      replied: async () => {},
      setNotify: async (_u: string, _p: string, _r: string, enabled: boolean) => {
        row = { ...row, notify: enabled }
        return true
      },
      persist: async () => {
        await options.commit?.()
        row = { ...row, verified_at: new Date() }
        return row
      },
      ...options.store,
    } as ChatStore,
    async (input) => {
      asks.push(input)
      return options.dispatch?.(input) ?? '收到问题'
    },
    undefined,
    {
      qq: async (c: Channel) => {
        channel = c
        c.state('online')
        c.notify(async (text) => {
          push.push(text)
        })
        await new Promise<void>((ok) => c.signal.addEventListener('abort', () => ok()))
      },
    } as Record<Platform, Adapter>,
    () => ({
      id: 'app',
      secret: 'unused',
      ...(options.pending ? { challenge: 'pair' } : { sender: 'owner' }),
    }),
    undefined,
    options.runtime,
  )
  await hub.start()
  t.after(() => hub.stop())
  function send(id: string, text: string, more: Partial<Incoming> = {}) {
    return channel.deliver({
      id,
      sender: 'owner',
      text,
      reply: async (text) => {
        sent.push(text)
      },
      ...more,
    })
  }
  return { hub, asks, push, sent, send }
}

test('a private question arriving after the code ACK waits for commit exactly once; no early actions or bystanders', async (t) => {
  const gate = deferred()
  const { send, asks, sent } = await setup(t, { pending: true, commit: () => gate.ready })
  const pair = send('1', 'pair')
  await flush()
  assert.match(sent[0]!, /正在连接/)
  assert.doesNotMatch(sent[0]!, /回到从简确认/)
  const arrivals = [
    send('2', '首问'),
    send('2', '首问'),
    send('3', 'stranger', { sender: 'else' }),
    send('4', 'team', { group: 'g' }),
    send('5', '确认 AB12'),
  ]
  await flush()
  assert.equal(asks.length, 0)
  gate.release()
  await Promise.all([pair, ...arrivals])
  await send('2', '首问')
  await send('5', '确认 AB12')
  assert.deepEqual(
    asks.map((a) => a.text),
    ['首问'],
  )
  assert.match(sent.join(''), /操作指令未执行/)
})

test('failed binding and a failed code ACK cannot admit the queued first message', async (t) => {
  for (const failAck of [true, false]) {
    const gate = deferred()
    let writes = 0
    const { send, asks, sent, hub } = await setup(t, {
      pending: true,
      commit: async () => {
        writes++
        await gate.ready
        throw new Error('expired')
      },
    })
    const pair = send(
      'code',
      'pair',
      failAck
        ? {
            reply: async () => {
              await gate.ready
              throw new Error('no ACK')
            },
          }
        : {},
    )
    await flush()
    const question = send('q', '我的问题')
    gate.release()
    await Promise.all([pair, question])
    assert.equal(asks.length, 0)
    assert.equal(writes, failAck ? 0 : 1)
    assert.equal((await hub.list('7'))[0]?.verified, false)
    assert.match(sent.at(-1)!, /未处理/)
  }
})

test('route lookup failure does not swap assistants; explicit replay uses the original input exactly once', async (t) => {
  let unavailable = false
  const route: string[] = []
  const bridge = createAssistantChatBridge({
    cacheTtlMs: 0,
    requestContainer: async (r) => {
      if (unavailable) throw new Error('timeout')
      return {
        status: 200,
        data: r.pathAndQuery.endsWith('preferences')
          ? { ok: true, preferences: { chatAppsSyncEnabled: true } }
          : { ok: true, sessionId: 'web-assistant-u7' },
      }
    },
  })
  const { send, sent } = await setup(t, {
    dispatch: async (input) => {
      const output = await bridge.handleInbound(input)
      if (output.kind === 'reply') return output.text
      route.push(`${output.request.peer}:${output.request.text}`)
      return '完成'
    },
  })
  await send('a', '第一问')
  unavailable = true
  await send('b', '第二问')
  assert.match(sent.at(-1)!, /未发送.*重试上条/)
  unavailable = false
  await send('c', '重试上条')
  await send('d', '重试上条')
  assert.match(sent.at(-1)!, /没有待重试/)
  assert.deepEqual(route, ['web-assistant-u7:第一问', 'web-assistant-u7:第二问'])
  unavailable = true
  await send('e', '确认')
  assert.match(sent.at(-1)!, /暂时无法核对/)
  await send('f', '重试上条')
  assert.match(sent.at(-1)!, /没有待重试/)
})

test('unknown reply ACK remains recoverable; collection waits for a real result and platform ACK', async (t) => {
  let text = ''
  const { send, sent, hub } = await setup(t, {
    dispatch: async (input) => {
      input.onPeer?.(input.peer)
      input.onSubmitted?.()
      return '结论'
    },
    runtime: {
      tasks: { read: async () => ({ state: 'completed', text }), stop: async () => false },
    },
  })
  const lost = {
    reply: async () => {
      throw new ReplyOutcomeUnknown('disconnected')
    },
  }
  const item = async () => (await hub.list('7'))[0]!
  await send('a', '生成报告', lost)
  assert.match((await item()).error!, /连接中断.*取结果/)
  assert.equal((await item()).recovering, true)
  await send('b', '取结果')
  assert.equal((await item()).recovering, true)
  text = '最终结论'
  await send('c', '取结果', lost)
  assert.equal((await item()).recovering, true)
  await send('d', '取结果')
  assert.equal(sent.at(-1), '最终结论')
  assert.equal((await item()).recovering, false)
  assert.equal((await item()).error, undefined)
})

test('owner observations update live, do not fabricate capability checks and do not cross users', async (t) => {
  const { hub, send } = await setup(t, {
    runtime: {
      preferences: { load: async () => ({ primary: 'qq' }), save: async () => true },
      sync: () => true,
      available: async () => false,
    },
  })
  const state = () => hub.channelHealth('7')?.qq
  assert.equal(state()?.observedAt, undefined)
  assert.equal(state()?.route, 'primary')
  assert.equal(state()?.sync, true)
  assert.equal(state()?.notify, true)
  assert.equal(state()?.agent, 'writer')
  assert.equal(hub.channelHealth('8'), undefined)
  const fields = {
    action: 'notify',
    enabled: false,
    id: '',
    secret: '',
    group: false,
    model: 'test',
    agent: 'gone',
    revision: 'b'.repeat(36),
  }
  await hub.change('7', 'qq', fields)
  assert.equal(state()?.notify, false)
  await assert.rejects(hub.change('7', 'qq', { ...fields, action: 'settings' }), /原助手不可用/)
  await send('id', '你好')
  const item = (await hub.list('7'))[0]!
  assert.deepEqual(item.health, { text: 'ok' })
  assert.ok(item.healthAt && item.healthAt === state()?.observedAt)
})

test('Web task dispatch may lag its terminal frame; one signed-in link per task, no body or unsafe path', async (t) => {
  let probes = 0
  let claims = 0
  const { hub, push } = await setup(t, {
    runtime: { publicOrigin: 'https://example.invalid' },
    store: {
      noticeState: async () =>
        ++probes === 1 ? undefined : { eligible: true, completedAt: new Date('2026-12-27T15:49Z') },
      claimNotice: async () => {
        claims++
        return true
      },
    },
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const emit = (id: string) => hub.onTaskFinal('7', 'webxyz', id)
  emit('one')
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(push.length, 0)
  emit('one')
  t.mock.timers.tick(3000)
  await flush()
  emit('one')
  emit('two')
  t.mock.timers.tick(3000)
  await flush()
  assert.equal(claims, 2)
  assert.equal(push.length, 2)
  assert.notEqual(push[0], push[1])
  assert.match(push[0]!, /#\w{6}.*23:49.*登录.*\nhttps:\/\/example.invalid\/s\/webxyz/)
  assert.doesNotMatch(
    webTaskNotice('abcdef', 'web../other', undefined, 'https://example.invalid'),
    /https|other/,
  )
})

test('Web task completion notice sends session title, cleaned body, file count and session link sized per platform', async (t) => {
  let reads = 0
  const { hub, push } = await setup(t, {
    runtime: {
      publicOrigin: 'https://example.invalid',
      tasks: {
        read: async () => ({ state: 'unknown' }),
        stop: async () => false,
        readWebNotice: async ({ peer, message }) => {
          reads++
          assert.equal(peer, 'webxyz')
          assert.equal(message, 'm-long-1')
          return {
            title: '宿主机安全复核',
            text: '第一轮复查全部通过，未发现异常进程。',
            files: ['/home/agent/.openclaude/generated/report.pdf'],
          }
        },
      },
    },
    store: {
      noticeState: async () => ({ eligible: true, completedAt: new Date('2026-12-27T15:49Z') }),
      claimNotice: async () => true,
    },
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  hub.onTaskFinal('7', 'webxyz', 'm-long-1')
  t.mock.timers.tick(3000)
  await flush()
  await flush()
  assert.equal(reads, 1)
  assert.equal(push.length, 1)
  assert.match(push[0]!, /【宿主机安全复核】已完成.*23:49/)
  assert.match(push[0]!, /第一轮复查全部通过，未发现异常进程。/)
  assert.match(push[0]!, /已生成 1 个文件/)
  assert.match(push[0]!, /原会话：https:\/\/example\.invalid\/s\/webxyz/)

  const longBody = '核验记录。'.repeat(300)
  const qqNotice = webTaskNotice(
    'abcdef',
    'webxyz',
    new Date('2026-12-27T15:49Z'),
    'https://example.invalid',
    'Asia/Taipei',
    { title: '新会话', text: longBody },
    'qq',
  )
  assert.ok(Array.from(qqNotice).length <= 1000)
  assert.doesNotMatch(qqNotice, /【新会话】/)
  assert.match(qqNotice, /从简任务已完成/)
  assert.match(qqNotice, /原会话：https:\/\/example\.invalid\/s\/webxyz/)

  const feishuNotice = webTaskNotice(
    'abcdef',
    'webxyz',
    new Date('2026-12-27T15:49Z'),
    'https://example.invalid',
    'Asia/Taipei',
    { title: '完整长报', text: longBody },
    'feishu',
  )
  assert.ok(feishuNotice.includes(longBody))
})

test('push receipt separates acknowledged, duplicate, quiet, offline, failed and uncertain; no backup on ACK loss', async () => {
  const routing = new AssistantPush()
  let sends = 0
  const target = (p: Platform) => ({
    revision: '1',
    send: async () => {
      sends++
      if (p === 'qq') throw new ReplyOutcomeUnknown('timeout')
      return true
    },
  })
  const prefs = { primary: 'qq', backup: 'wechat' } as const
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await routing.deliver('7', 'a', prefs, target), {
      delivered: 0,
      outcome: 'unknown',
    })
  assert.equal(sends, 1)
  const route = { primary: 'wechat' } as const
  assert.deepEqual(await routing.deliver('7', 'b', route, target), {
    delivered: 1,
    outcome: 'delivered',
  })
  assert.equal((await routing.deliver('7', 'b', route, target)).outcome, 'duplicate')
  assert.equal((await routing.deliver('7', 'c', route, () => undefined)).outcome, 'unavailable')
  assert.equal(
    (
      await routing.deliver('7', 'd', route, () => ({
        revision: '1',
        send: async () => {
          throw new Error('denied')
        },
      }))
    ).outcome,
    'failed',
  )
  const time = new Date().getUTCHours()
  const quiet =
    time >= 12
      ? { zone: 'UTC', start: '10:00', end: '02:00' }
      : { zone: 'UTC', start: '22:00', end: '14:00' }
  assert.equal((await routing.deliver('7', 'e', { ...route, quiet }, target)).outcome, 'quiet')
  assert.equal(sends, 2)
  // Explicit scheduled reminders bypass quiet hours while ordinary callbacks stay quiet.
  assert.deepEqual(
    await routing.deliver('7', 'e-reminder', { ...route, quiet }, target, { bypassQuiet: true }),
    { delivered: 1, outcome: 'delivered' },
  )
  assert.equal(sends, 3)
})

test('ChatHub.sendAssistantPushReceipt exempts explicit reminders from quiet hours', async (t) => {
  const time = new Date().getUTCHours()
  const quiet =
    time >= 12
      ? { zone: 'UTC', start: '10:00', end: '02:00' }
      : { zone: 'UTC', start: '22:00', end: '14:00' }
  const { hub, push } = await setup(t, {
    runtime: {
      preferences: {
        load: async () => ({ primary: 'qq', quiet }),
        save: async () => true,
      },
    },
  })
  assert.deepEqual(await hub.sendAssistantPushReceipt('7', 'cb-1', '普通回调', 'callback'), {
    delivered: 0,
    outcome: 'quiet',
  })
  assert.equal(push.length, 0)
  assert.deepEqual(await hub.sendAssistantPushReceipt('7', 'rem-1', '⏰ 23:00 吃药', 'reminder'), {
    delivered: 1,
    outcome: 'delivered',
  })
  assert.equal(push.length, 1)
  assert.match(push[0]!, /23:00 吃药/)
})

test('a restart during a long send keeps the submitted pointer; short labels never retain the private question', async (t) => {
  const writes: string[] = []
  const gate = deferred()
  const started = deferred()
  const { send, sent } = await setup(t, {
    dispatch: async (input) => {
      input.onPeer?.(input.peer)
      input.onSubmitted?.()
      return '输出'
    },
    runtime: {
      bookmarks: {
        get: async () => undefined,
        claim: async () => true,
        put: async (_origin, task) => {
          writes.push(JSON.stringify(task))
        },
      },
    },
  })
  const first = send('first', '翻译 Confidential', {
    reply: async () => {
      started.release()
      await gate.ready
    },
  })
  await started.ready
  await flush()
  assert.equal(writes.length, 1)
  assert.equal(JSON.parse(writes[0]!).pending, 'disconnected')
  gate.release()
  await first
  await flush()
  assert.equal(JSON.parse(writes.at(-1)!).pending, undefined)
  await send('list', '查看任务')
  assert.match(sent.at(-1)!, /文本翻译/)
  assert.doesNotMatch(writes.join('') + sent.join(''), /Confidential/)
})
