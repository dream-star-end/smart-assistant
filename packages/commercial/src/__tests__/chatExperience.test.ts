import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { ChatRequest } from '../chatApps/hub.js'
import { ChatHub } from '../chatApps/hub.js'
import {
  platforms,
  type Platform,
  type Adapter,
  type Incoming,
  type Channel,
} from '../chatApps/protocol.js'
import type { Row, ChatStore } from '../chatApps/store.js'
import { type ChatRuntime, TaskRecall, taskStatus } from '../chatApps/taskRecall.js'
import { quietNow, parseChatPreferences, type ChatPreferences } from '../chatApps/notifications.js'
import { chatPreferences } from '../bootstrap/personalChatApps.js'
import { createTaskBookmarks } from '../bootstrap/chatBookmarks.js'

const img = {
  kind: 'image' as const,
  filename: 'test.png',
  download: async () => Buffer.from('ok'),
}
const file = '/home/agent/.openclaude/generated/工作表.xlsx'
const settings = {
  id: '',
  secret: '',
  action: 'settings',
  model: 'test',
  agent: 'main',
  group: true,
  notify: true,
  revision: '00000000-0000-0000-0000-000000000003',
}
function hold() {
  let done!: () => void
  const promise = new Promise<void>((resolve) => {
    done = resolve
  })
  return { promise, done }
}
async function fixture(t: TestContext, p: Platform = 'feishu', api: ChatRuntime = {}) {
  const requests: ChatRequest[] = []
  const sent: string[] = []
  const files: string[] = []
  const cutoffs: (number | undefined)[] = []
  const tokens: string[] = []
  const hooks: { check?: () => Promise<boolean> } = {}
  const start = hold()
  const end = hold()
  const flags = { wait: false, answer: '结果', pending: false, fail: false, version: 'original' }
  let channel!: Channel
  let id = 0
  let connections = 0
  const row = {
    ...settings,
    uid: '7',
    platform: p,
    verified_at: new Date(),
    paused: false,
    allow_group: true,
  } as unknown as Row
  const store = {
    list: async () => [row],
    current: async () => (hooks.check ? hooks.check() : true),
    persist: async (record: Row, bot: { dmToken?: string }) => {
      if (bot.dmToken) tokens.push(bot.dmToken)
      return record
    },
    replied: async () => {},
    expire: async () => {},
    mutate: async () => true,
    setNotify: async () => true,
  } as unknown as ChatStore
  const hub = new ChatHub(
    store,
    async (input) => {
      requests.push(input)
      input.onPeer?.(input.peer)
      input.onSubmitted?.()
      start.done()
      if (flags.wait) await end.promise
      if (flags.pending) input.onPending?.('timeout')
      return flags.answer
    },
    undefined,
    {
      [p]: async (c: Channel) => {
        connections++
        channel = c
        c.state('online')
        c.notify(async (v) => {
          sent.push(v)
        })
        await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()))
      },
    } as Record<Platform, Adapter>,
    () => ({ id: 'bot', secret: 'mock', sender: 'owner' }),
    {
      save: async () => ({ kind: 'image', url: '/api/media/test.png' }),
      open: async (_, f, _since, _link, cutoff) => {
        cutoffs.push(cutoff)
        return {
          kind: 'file',
          filename: f.filename,
          content: Buffer.from(flags.version),
          mimeType: 'application/octet-stream',
        }
      },
    },
    api,
  )
  await hub.start()
  t.after(() => hub.stop())
  const send = (text: string, extra: Partial<Incoming> = {}) =>
    channel.deliver({
      text,
      sender: 'owner',
      id: String(++id),
      reply: async (v) => {
        sent.push(v)
      },
      sendMedia: async (f) => {
        if (flags.fail) throw Error('ambiguous')
        files.push(f.filename)
      },
      ...extra,
    })
  return {
    hub,
    flags,
    requests,
    files,
    send,
    sent,
    start,
    end,
    cutoffs,
    tokens,
    hooks,
    connections: () => connections,
  }
}
for (const platform of platforms) {
  test(`${platform} setting changes preserve active response and unsuccessful retry; explicit retrieval checks fingerprint`, async (t) => {
    const r = await fixture(t, platform)
    r.flags.wait = true
    r.flags.answer = file
    r.flags.fail = true
    const active = r.send('导出')
    await r.start.promise
    await r.hub.change('7', platform, { ...settings, action: 'notify', enabled: false })
    await r.hub.change('7', platform, { ...settings, model: 'new-model' })
    assert.equal(r.requests[0]!.model, 'test')
    assert.equal(r.requests[0]!.signal.aborted, false)
    r.end.done()
    await active
    assert.match(r.sent[0]!, /重发附件/)
    assert.equal((await r.hub.list('7'))[0]?.health?.send, 'failed')
    await r.hub.change('7', platform, settings)
    assert.equal(r.connections(), 1)
    r.flags.fail = false
    await r.send('重发附件')
    assert.deepEqual(r.files, ['工作表.xlsx'])
    await r.send('取回上次文件')
    assert.equal(r.files.length, 2)
    r.flags.version = 'changed'
    await r.send('取回上次文件')
    assert.equal(r.files.length, 2)
    assert.equal(r.requests.length, 1)
    assert.equal(r.hub.channelHealth('7')?.[platform]?.text, 'ok')
  })
}
test('two photos + immediate caption become one turn; failed reads preserve the question for resend', async (t) => {
  const r = await fixture(t)
  await Promise.all([
    r.send('', { media: [img] }),
    r.send('', { media: [img] }),
    r.send('比较两图'),
  ])
  assert.equal(r.requests.length, 1)
  assert.match(r.requests[0]!.text, /比较两图/)
  assert.equal(r.requests[0]!.media?.length, 2)
  await r.send('只翻译标题', {
    media: [
      {
        ...img,
        download: async () => {
          throw new Error('no permission')
        },
      },
    ],
  })
  assert.equal(r.requests.length, 1)
  assert.match(r.sent.at(-1)!, /已保留问题/)
  assert.equal(r.hub.channelHealth('7')?.feishu?.receive, 'failed')
  await r.send('', { media: [img] })
  assert.match(r.requests[1]!.text, /只翻译标题/)
  assert.equal(r.hub.channelHealth('7')?.feishu?.receive, 'ok')
})
test('busy DM does not block group commands; group revocation aborts group only', async (t) => {
  const r = await fixture(t)
  r.flags.wait = true
  const a = r.send('DM')
  await r.start.promise
  await r.send('/ping', { group: 'team' })
  const b = r.send('group', { group: 'team' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(r.requests.length, 2)
  await r.hub.change('7', 'feishu', { ...settings, group: false })
  assert.equal(r.requests[1]!.signal.aborted, true)
  assert.equal(r.requests[0]!.signal.aborted, false)
  r.end.done()
  await Promise.all([a, b])
  assert.deepEqual(r.sent, ['连接正常，我能收到你的消息。', '结果'])
})
test('manual stop targets the current accepted turn; pending messages are cleared, approval is never queued', async (t) => {
  const stops: string[] = []
  const r = await fixture(t, 'qq', {
    tasks: {
      read: async () => ({ state: 'running' }),
      stop: async (target) => {
        stops.push(target.message)
        return true
      },
    },
  })
  r.flags.wait = true
  const first = r.send('开始')
  await r.start.promise
  const pending = r.send('后续内容')
  await r.send('确认')
  await r.send('查进度')
  await r.send('停止')
  assert.match(r.sent[0]!, /稍后再发/)
  assert.match(r.sent[1]!, /1 条等待/)
  assert.match(r.sent[2]!, /已清除 1 条/)
  assert.deepEqual(stops, [r.requests[0]!.message])
  r.end.done()
  await Promise.all([first, pending])
  assert.equal(r.requests.length, 1)
})
test('continue reads only the next page, scoped by group; no second model call', async (t) => {
  const r = await fixture(t, 'qq')
  r.flags.answer = `${'字'.repeat(1010)}最后的结论`
  await r.send('写长文')
  assert.match(r.sent.at(-1)!, /回复“继续阅读”/)
  await r.send('继续')
  assert.match(r.sent.at(-1)!, /最后的结论/)
  assert.equal(r.requests.length, 1)
})
test('long turn status and recovery use actual owner-scoped peer; completed race delivers directly and never exposes private URL in a group', async (t) => {
  let state: 'running' | 'completed' = 'running'
  const r = await fixture(t, 'wecom', {
    tasks: {
      read: async () =>
        state === 'running'
          ? { state: 'running', url: 'https://example.invalid/owner' }
          : {
              state: 'completed',
              text: '最后的结论',
              url: 'https://example.invalid/owner',
            },
      stop: async () => false,
    },
  })
  r.flags.pending = true
  await r.send('长任务')
  assert.match(r.sent[0]!, /取结果.*\nhttps:/)
  state = 'completed'
  await r.send('取结果')
  assert.equal(r.sent[1], '最后的结论')
  // When a pending turn has already completed on read, return the body immediately.
  await r.send('已完成的竞态长任务')
  assert.equal(r.sent[2], '最后的结论')
  state = 'running'
  await r.send('长任务', { group: 'team' })
  await r.send('查进度', { group: 'team' })
  assert.doesNotMatch(r.sent.slice(3).join(''), /https:/)
  assert.equal(r.requests.length, 3)
})
test('recovery notification is owner-bound, once-only; fresh state supersedes approval', async () => {
  assert.match(taskStatus({ state: 'running' }, 'approval'), /处理中|仍在处理/)
  const sent: string[] = []
  const recall = new TaskRecall(
    { tasks: { read: async () => ({ state: 'completed' }), stop: async () => false } },
    {
      uid: '7',
      platform: 'qq',
      eligible: () => true,
      current: async () => true,
      notify: async (text) => {
        sent.push(text)
      },
    },
  )
  const entry = {
    uid: '7',
    message: 'm',
    peer: 'peer',
    pending: 'timeout' as const,
    group: false,
    since: Date.now(),
    until: Date.now() + 60000,
  }
  recall.remember('origin', entry)
  recall.final('peer', 'm')
  recall.sweep(Date.now())
  recall.sweep(Date.now() + 44000)
  await new Promise<void>((resolve) => setImmediate(resolve))
  recall.sweep(Date.now() + 50000)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(sent.length, 1)
  assert.match(sent[0]!, /取结果/)
})
test('bookmarks isolate user and origin, validate TTL and do not contain answer bytes', async () => {
  const values = new Map<string, string>()
  const cache = {
    get: async (k: string) => values.get(k) ?? null,
    set: async (k: string, v: string, _mode: 'EX', seconds: number, nx?: 'NX') => {
      assert.equal(seconds, 86400)
      if (nx && values.has(k)) return null
      values.set(k, v)
      return 'OK'
    },
  }
  const bookmarks = createTaskBookmarks(cache)
  const peer = `im${'1'.repeat(28)}`
  const item = {
    uid: '7',
    group: false,
    message: `im-${'a'.repeat(32)}`,
    peer,
    since: Date.now(),
    until: Date.now() + 60000,
  }
  await bookmarks.put(peer, item)
  assert.deepEqual(await bookmarks.get(peer, '7'), item)
  assert.equal(await bookmarks.get(peer, '8'), undefined)
  assert.equal(await bookmarks.get('different', '7'), undefined)
  assert.equal(await bookmarks.claim(peer, item), true)
  assert.equal(await bookmarks.claim(peer, item), false)
})
test('notification preferences validate, obey overnight quiet hours and preserve interactive replies', async (t) => {
  const quiet = { start: '23:00', end: '07:00', zone: 'Asia/Taipei' }
  assert.equal(quietNow({ quiet }, new Date('2026-01-01T16:00:00Z')), true)
  assert.equal(quietNow({ quiet }, new Date('2026-01-01T23:00:00Z')), false)
  assert.equal(parseChatPreferences({ primary: 'qq', backup: 'qq' }), undefined)
  assert.equal(parseChatPreferences({ quiet: { ...quiet, zone: 'fake/zone' } }), undefined)
  let prefs: ChatPreferences = {}
  const r = await fixture(t, 'feishu', {
    preferences: {
      load: async () => prefs,
      save: async (_, value) => {
        prefs = value
        return true
      },
    },
  })
  await r.hub.change('7', 'feishu', {
    ...settings,
    action: 'preferences',
    expected: {},
    preferences: { primary: 'feishu', quiet },
  })
  assert.deepEqual(await r.hub.preferences('7'), { primary: 'feishu', quiet })
  await r.send('/ping')
  assert.equal(r.sent.length, 1)
})
test('preferred push falls back once, including simultaneous retry and later primary recovery', async (t) => {
  const rows = ['wechat', 'qq', 'wecom'].map(
    (platform) => ({ uid: '7', revision: platform, verified_at: new Date(), platform }) as Row,
  )
  let fail = true
  const calls: string[] = []
  const adapter = (p: string) => async (c: Channel) => {
    c.state('online')
    c.notify(async () => {
      calls.push(p)
      if (p === 'qq' && fail) throw new Error()
    })
    await new Promise<void>((resolve) => c.signal.addEventListener('abort', () => resolve()))
  }
  const hub = new ChatHub(
    { list: async () => rows, current: async () => true } as unknown as ChatStore,
    async () => '',
    undefined,
    { wechat: adapter('wechat'), qq: adapter('qq'), wecom: adapter('wecom') } as Record<
      Platform,
      Adapter
    >,
    () => ({ id: 'app', secret: 'fake', sender: 'owner' }),
    undefined,
    {
      preferences: {
        load: async () => ({ primary: 'qq', backup: 'wechat' }),
        save: async () => true,
      },
    },
  )
  await hub.start()
  t.after(() => hub.stop())
  const send = () => hub.sendAssistantPush('7', 'same', '测试')
  assert.equal(
    (await Promise.all([send(), send()])).reduce((a, b) => a + b),
    1,
  )
  fail = false
  assert.equal(await send(), 0)
  assert.deepEqual(calls, ['qq', 'wechat'])
  assert.equal(hub.channelHealth('7')?.qq?.push, 'failed')
})

test('a maintenance sweep during a long turn cannot evict its continuation', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const r = await fixture(t, 'qq')
  r.flags.wait = true
  r.flags.answer = `${'答'.repeat(1080)}尾句`
  const first = r.send('长文')
  await r.start.promise
  t.mock.timers.tick(30000)
  r.end.done()
  await first
  await r.send('继续阅读')
  assert.match(r.sent.at(-1)!, /尾句/)
  assert.equal(r.requests.length, 1)
})

test('a slow token check cannot reverse a DM photo and its caption', async (t) => {
  const r = await fixture(t, 'wechat')
  const auth = hold()
  let n = 0
  r.hooks.check = async () => {
    if (++n === 1) await auth.promise
    return true
  }
  const photo = r.send('', { media: [img], dmToken: 'context-1' })
  const caption = r.send('说明', { dmToken: 'context-2' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  auth.done()
  await Promise.all([photo, caption])
  assert.deepEqual(r.tokens, ['context-1', 'context-2'])
  assert.equal(r.requests.length, 1)
  assert.match(r.requests[0]!.text, /说明/)
  assert.equal(r.requests[0]!.media?.length, 1)
})

test('stop rechecks active work if authorization crosses the album timer', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const r = await fixture(t)
  r.flags.wait = true
  const auth = hold()
  let n = 0
  r.hooks.check = async () => {
    if (++n === 1) await auth.promise
    return true
  }
  const photo = r.send('', { media: [img] })
  const stop = r.send('停止')
  t.mock.timers.tick(1000)
  await r.start.promise
  auth.done()
  await stop
  assert.equal(r.requests[0]!.stopSignal?.aborted, true)
  r.end.done()
  await photo
})

test('continuation and result aliases never become captions', async (t) => {
  const r = await fixture(t)
  const incoming = r.send('', { media: [img] })
  await r.send('继续阅读')
  await r.send('查看结果')
  assert.equal(r.sent.filter((x) => x.includes('指令不会排队')).length, 2)
  await r.send('停止')
  await incoming
  assert.equal(r.requests.length, 0)
})

test('group history is removed on group revocation even after re-enabling', async (t) => {
  const r = await fixture(t, 'feishu', {
    tasks: {
      read: async () => ({ state: 'completed', text: '以前的群结果' }),
      stop: async () => false,
    },
  })
  await r.send('之前的问题', { group: 'team' })
  await r.hub.change('7', 'feishu', { ...settings, group: false })
  await r.hub.change('7', 'feishu', settings)
  await r.send('取结果', { group: 'team' })
  assert.match(r.sent.at(-1)!, /暂无可取回/)
})

test('submitted task has a restart marker, first delayed delivery uses terminal time and later retrieval checks digest', async (t) => {
  const marks: (string | undefined)[] = []
  let ended: number | undefined
  let path = file
  const r = await fixture(t, 'wecom', {
    tasks: {
      read: async () => ({
        state: 'completed',
        completedAt: ended,
        text: '生成成功',
        files: [path],
      }),
      stop: async () => false,
    },
    bookmarks: {
      get: async () => undefined,
      put: async (_o, task) => {
        marks.push(task.pending)
      },
      claim: async () => true,
    },
  })
  r.flags.pending = r.flags.wait = true
  const job = r.send('长任务')
  await r.start.promise
  assert.deepEqual(marks, ['disconnected'])
  ended = Date.now()
  r.end.done()
  await job
  await r.send('取结果')
  assert.deepEqual(r.cutoffs, [ended])
  assert.deepEqual(r.files, ['工作表.xlsx'])
  assert.deepEqual(marks, ['disconnected', 'timeout', undefined])
  r.flags.version = 'overwritten'
  await r.send('取结果')
  await r.send('取回上次文件')
  assert.equal(r.files.length, 1)
  assert.deepEqual(r.cutoffs, [ended, ended])
  ended = undefined
  path = file.replace('工作表', '第二份')
  await r.send('下一个任务')
  await r.send('取结果')
  assert.doesNotMatch(r.sent.at(-1)!, /取回上次文件/)
  r.flags.version = 'original'
  await r.send('取回上次文件')
  assert.equal(r.files.length, 1)
})

test('routing CAS preserves another tab’s changes and fails closed on unavailable preferences', async () => {
  let version = ''
  const access = chatPreferences(
    async () => ({ routing: { primary: 'qq' }, version: '401' }),
    async (_uid, _patch, v) => {
      version = String(v)
      return { prefs: {}, updated_at: '' }
    },
  )
  assert.equal(await access.save('7', {}, {}), false)
  assert.equal(version, '')
  assert.equal(await access.save('7', { primary: 'feishu' }, { primary: 'qq' }), true)
  assert.equal(version, '401')
  await assert.rejects(
    chatPreferences(async () => ({ routing: { primary: 'bad' }, version: '401' })).load('7'),
  )
})

test('proactive notices never send a partial link', async (t) => {
  const r = await fixture(t, 'qq')
  assert.equal(
    await r.hub.sendAssistantPush(
      '7',
      'push-1',
      `${'结论。'.repeat(305)}https://example.invalid/${'a'.repeat(100)}`,
    ),
    1,
  )
  assert.doesNotMatch(r.sent[0]!, /https:/)
  assert.match(r.sent[0]!, /从简查看/)
})
