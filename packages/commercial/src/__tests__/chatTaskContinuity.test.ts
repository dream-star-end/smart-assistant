import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTaskBookmarks } from '../bootstrap/chatBookmarks.js'
import { createAlbumQueue } from '../chatApps/album.js'
import type { ChatRequest } from '../chatApps/hub.js'
import { createInbox } from '../chatApps/inbox.js'
import { platforms, type Incoming, type Platform } from '../chatApps/protocol.js'
import type { Row } from '../chatApps/store.js'
import { TaskRecall, type ChatRuntime } from '../chatApps/taskRecall.js'

function gate() {
  let open!: () => void
  const wait = new Promise<void>((ok) => {
    open = ok
  })
  return { wait, open }
}
const settle = () => new Promise<void>((resolve) => setImmediate(resolve))
function storage() {
  const values = new Map<string, string>()
  const bookmarks = createTaskBookmarks({
    get: async (key) => values.get(key) ?? null,
    set: async (key, value, _mode, _ttl, nx?: 'NX') => {
      if (nx && values.has(key)) return null
      values.set(key, value)
      return 'OK'
    },
  })
  return { values, bookmarks, answers: new Map<string, string>() }
}

function fixture(platform: Platform = 'qq', store = storage(), agent = 'main') {
  const sent: string[] = []
  const calls: ChatRequest[] = []
  const notices: string[] = []
  const stops: string[] = []
  const ctrl = new AbortController()
  const row = {
    uid: '7',
    revision: 'binding-a',
    agent,
    platform,
    verified_at: new Date(),
    allow_group: true,
  } as Row
  const api: ChatRuntime = {
    bookmarks: store.bookmarks,
    tasks: {
      read: async ({ message }) => {
        const text = store.answers.get(message)
        return text ? { state: 'completed', text } : { state: 'running' }
      },
      stop: async ({ message, current }) => {
        if (!(await current())) return false
        stops.push(message)
        return true
      },
    },
  }
  let auth: ReturnType<typeof gate> | undefined
  const current = async () => {
    const next = auth
    auth = undefined
    if (next) await next.wait
    return !ctrl.signal.aborted
  }
  const recall = new TaskRecall(api, {
    uid: '7',
    platform,
    current,
    eligible: () => !ctrl.signal.aborted,
    notify: async (text) => {
      notices.push(text)
    },
  })
  const waits = new Map<string, ReturnType<typeof gate>>()
  const inbox = createInbox(
    {
      signal: ctrl.signal,
      health: {},
      recall,
      current,
      row: () => row,
      replied: async () => {},
      dispatch: async (input) => {
        calls.push(input)
        input.onPeer?.(input.peer)
        if (input.text === '未提交') return '尚未受理'
        input.onSubmitted?.()
        await waits.get(input.text)?.wait
        if (input.text.includes('未结')) input.onPending?.('timeout')
        if (input.text === '长文') return `${'段'.repeat(5200)}尾句`
        return `回复：${input.text}`
      },
    },
    api,
  )
  let id = 0
  const send = (text: string, extra: Partial<Incoming> = {}) =>
    inbox.deliver({
      sender: 'owner',
      id: `${agent}-${++id}`,
      text,
      reply: async (body) => {
        sent.push(body)
      },
      ...extra,
    })
  return {
    ctrl,
    inbox,
    calls,
    stops,
    sent,
    notices,
    send,
    row,
    store,
    slow: () => {
      auth = gate()
      return auth
    },
    hold: (text: string) => {
      const item = gate()
      waits.set(text, item)
      return item
    },
  }
}

test('Stop cannot migrate from A to B when the binding check stalls', async () => {
  const r = fixture()
  const a = r.hold('A')
  const b = r.hold('B')
  const first = r.send('A')
  await settle()
  const check = r.slow()
  const stop = r.send('停止')
  a.open()
  await first
  const next = r.send('B')
  await settle()
  check.open()
  await stop
  assert.match(r.sent.at(-1)!, /原任务已结束/)
  assert.deepEqual(r.stops, [])
  assert.equal(r.calls[1]!.stopSignal?.aborted, false)
  b.open()
  await next
})

test('Stop removes pre-existing queue only; messages after the boundary survive', async () => {
  const r = fixture()
  const a = r.hold('A')
  const first = r.send('A')
  await settle()
  const old = r.send('旧队列')
  const check = r.slow()
  const stop = r.send('停止')
  const next = r.send('新队列')
  check.open()
  await stop
  assert.deepEqual(r.stops, [r.calls[0]!.message])
  assert.match(r.sent[0]!, /清除 1 条/)
  a.open()
  await Promise.all([old, next, first])
  assert.deepEqual(
    r.calls.map((request) => request.text),
    ['A', '新队列'],
  )
})

test('pending tasks survive a rejected submission, assistant switch and restart; numbered actions stay exact', async () => {
  const r = fixture()
  await r.send('未结甲')
  await r.send('未提交')
  await r.send('查进度')
  assert.match(r.sent.at(-1)!, /任务 1.*取结果 1/)
  r.row.agent = 'new'
  await r.send('未结乙')
  await r.send('停止')
  assert.match(r.sent.at(-1)!, /2 · .*\n1 · /)
  assert.deepEqual(r.stops, [])
  await settle()
  const first = r.calls[0]!
  const second = r.calls[2]!
  assert.notEqual(first.peer, second.peer)
  r.ctrl.abort()
  assert.doesNotMatch(JSON.stringify([...r.store.values.values()]), /未结|未提交|回复/)
  const restarted = fixture('qq', r.store, 'third')
  await restarted.send('查看任务')
  assert.match(restarted.sent.at(-1)!, /2 · .*\n1 · /)
  await restarted.send('停止 2')
  assert.deepEqual(restarted.stops, [second.message])
  restarted.store.answers.set(first.message, '独立结果甲')
  restarted.inbox.final(first.peer, first.message)
  restarted.inbox.sweep(Date.now())
  await settle()
  assert.equal(restarted.notices.length, 1)
  assert.match(restarted.notices[0]!, /任务 1｜已完成/)
  assert.match(restarted.notices[0]!, /独立结果甲/)
  await restarted.send('取结果 1')
  assert.equal(restarted.sent.at(-1), '独立结果甲')
  await restarted.send('查进度 ２')
  assert.match(restarted.sent.at(-1)!, /任务 2.*取结果 2/)
  await restarted.send('取结果 999')
  assert.match(restarted.sent.at(-1)!, /编号不存在/)
  assert.equal(restarted.calls.length, 0)
  assert.equal(restarted.inbox.recovering(), true)
})

test('background completion pushes long body preview or attachment hint and keeps pending for follow-up retrieval', async () => {
  const notices: string[] = []
  let reply: Awaited<ReturnType<NonNullable<ChatRuntime['tasks']>['read']>> = {
    state: 'completed',
    text: '长文结果。'.repeat(300),
    url: 'https://example.invalid/s/im1',
  }
  const recall = new TaskRecall(
    { tasks: { read: async () => reply, stop: async () => false } },
    {
      uid: '7',
      platform: 'qq',
      eligible: () => true,
      current: async () => true,
      notify: async (text) => {
        notices.push(text)
      },
    },
  )
  const makeEntry = (message: string) => ({
    uid: '7',
    message,
    peer: 'peer',
    pending: 'timeout' as const,
    group: false,
    since: Date.now(),
    until: Date.now() + 60000,
  })
  recall.remember('origin', makeEntry('m-long'))
  recall.final('peer', 'm-long')
  recall.sweep(Date.now())
  await settle()
  assert.equal(notices.length, 1)
  assert.ok(Array.from(notices[0]!).length <= 1000)
  assert.match(notices[0]!, /任务 1｜已完成/)
  assert.match(notices[0]!, /长文结果。/)
  assert.match(notices[0]!, /取结果 1/)
  assert.equal(recall.recovering('origin'), true)

  reply = {
    state: 'completed',
    text: '已生成表格。',
    files: ['/home/agent/.openclaude/generated/out.xlsx'],
  }
  recall.remember('origin', makeEntry('m-file'))
  recall.final('peer', 'm-file')
  recall.sweep(Date.now())
  await settle()
  assert.match(notices[1]!, /任务 2｜已完成/)
  assert.match(notices[1]!, /已生成表格。/)
  assert.match(notices[1]!, /含 1 个附件.*取结果 2/)

  reply = { state: 'failed', reason: '账户余额不足，请充值后重试。' }
  recall.remember('origin', makeEntry('m-fail'))
  recall.final('peer', 'm-fail')
  recall.sweep(Date.now())
  await settle()
  assert.match(notices[2]!, /任务 3｜这次任务未完成：账户余额不足/)
})

test('group revocation drops the entire group index, never a DM or the other way round', async () => {
  const r = fixture()
  await r.send('未结私聊')
  await r.send('未结群任务', { group: 'x' })
  await r.send('未结群下一个', { group: 'x' })
  await r.send('查看任务', { group: 'y' })
  assert.match(r.sent.at(-1)!, /暂无/)
  const check = r.slow()
  const stop = r.send('停止 2', { group: 'x' })
  r.inbox.revokeGroups()
  check.open()
  await stop
  assert.deepEqual(r.stops, [])
  await r.send('取结果 1', { group: 'x' })
  assert.match(r.sent.at(-1)!, /编号不存在/)
  await r.send('停止 1')
  assert.deepEqual(r.stops, [r.calls[0]!.message])
})

for (const platform of platforms) {
  test(`${platform}: direct, quoted, expired and restarted page requests do not call the model`, async () => {
    const r = fixture(platform)
    await r.send('长文')
    assert.match(r.sent.at(-1)!, /继续阅读/)
    await settle()
    assert.doesNotMatch(JSON.stringify([...r.store.values.values()]), /段|尾句/)
    r.inbox.sweep(Date.now() + 121 * 60_000)
    await r.send('继续')
    assert.match(r.sent.at(-1)!, /取结果 1/)
    r.ctrl.abort()
    const next = fixture(platform, r.store, 'new')
    await next.send('继续')
    await next.send('继续阅读', { quote: '停止 1' })
    await next.send('继续阅读', { loadQuote: async () => assert.fail() })
    assert.equal(next.sent.length, 3)
    assert.ok(next.sent.every((text) => text.includes('取结果 1')))
    assert.equal(next.calls.length, 0)
    assert.deepEqual(next.stops, [])
    await next.send('继续做下一项')
    await next.send('继续')
    assert.equal(next.calls.length, 2)
    await next.send('长文')
    await next.send('继续阅读', { loadQuote: async () => assert.fail() })
    assert.match(next.sent.at(-1)!, /段/)
    assert.equal(next.calls.length, 3)
  })
}

test('an explicit slot can adopt one collecting photo, but unrelated commands cannot be captions', async () => {
  const events: Incoming[] = []
  const blocked: string[] = []
  const queue = createAlbumQueue(
    new AbortController().signal,
    async (m) => {
      events.push(m)
    },
    async (m) => {
      blocked.push(m.text)
    },
  )
  const m = { id: '1', sender: 'owner', text: '', reply: async () => {} }
  const photo = queue.enqueue({
    ...m,
    media: [{ kind: 'image', download: async () => Buffer.from('x') }],
  })
  for (const text of [
    '取消补传',
    '先分析',
    '单独查看',
    '下一份',
    '重发第 1 份附件',
    '重试上条',
    '按顺序补传',
  ])
    await queue.enqueue({ ...m, text })
  assert.equal(blocked.length, 7)
  await queue.enqueue({ ...m, text: '补传第 2 件' })
  await photo
  assert.equal(events.length, 1)
  assert.equal(events[0]!.text, '补传第 2 件')
  assert.equal(events[0]!.media?.length, 1)
})

test('numbered result remains pinned even when a newer result has been delivered', async () => {
  const r = fixture()
  await r.send('未结甲')
  await r.send('正常乙')
  r.store.answers.set(r.calls[0]!.message, '甲'.repeat(1300))
  await r.send('取结果 1')
  assert.match(r.sent.at(-1)!, /甲.*\n\n.*继续阅读/)
  await settle()
  r.ctrl.abort()
  const next = fixture('qq', r.store, 'other')
  await next.send('继续阅读')
  assert.match(next.sent.at(-1)!, /取结果 1/)
  await next.send('取结果 1')
  assert.match(next.sent.at(-1)!, /甲/)
  assert.equal(next.calls.length, 0)
})

test('a missing platform ACK retains a retrievable pointer without retrying the reply', async () => {
  const r = fixture()
  let attempts = 0
  await assert.rejects(
    r.send('原问题', {
      reply: async () => {
        attempts++
        throw Error('not acknowledged')
      },
    }),
  )
  assert.equal(attempts, 1)
  assert.equal(r.inbox.recovering(), true)
  r.store.answers.set(r.calls[0]!.message, '只取回一次')
  await r.send('取结果')
  assert.equal(r.sent.at(-1), '只取回一次')
  assert.equal(r.inbox.recovering(), false)
  assert.equal(r.calls.length, 1)
})
