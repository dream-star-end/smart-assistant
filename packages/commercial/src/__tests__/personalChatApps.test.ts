import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { ChatHub, matchIncoming, type ChatRequest } from '../chatApps/hub.js'
import {
  createAssistantChatBridge,
  deriveAssistantConfirmationShortCode,
} from '../chatApps/assistantBridge.js'
import {
  createPersonalChatDispatch,
  requestUserAssistantContainer,
} from '../bootstrap/personalChatApps.js'
import { ContainerInternalRequestError } from '../http/containerInternalClient.js'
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

test('assistant routing: verified DM with sync=true routes to web-assistant-* with PG ownership and caches 30s TTL; group and sync=false stay on im<hash>', async () => {
  let clock = 1_000_000
  const containerCalls: Array<{ uid: string; method: string; pathAndQuery: string; body?: unknown }> = []
  let syncPref = true
  const bridge = createAssistantChatBridge({
    now: () => clock,
    requestContainer: async (req) => {
      containerCalls.push(req)
      if (req.pathAndQuery === '/api/assistant/preferences') {
        return { status: 200, data: { ok: true, preferences: { chatAppsSyncEnabled: syncPref } } }
      }
      if (req.pathAndQuery === '/api/assistant/primary-session') {
        return {
          status: 200,
          data: {
            ok: true,
            sessionId: `web-assistant-u${req.uid}`,
            agentId: 'main',
            title: '个人助理',
            mode: 'assistant_orchestrator',
            created: false,
          },
        }
      }
      return { status: 404, data: { ok: false } }
    },
  })

  const sessions = new Map<string, { userId: string; agentId: string; title: string }>()
  const turns: Array<{ uid: bigint; peer: string; agent: string; text: string }> = []
  const dispatch = createPersonalChatDispatch({
    assistantBridge: bridge,
    storage: {
      verifyClientSessionOwnership: (async (id: string, userId: string) => {
        const hit = sessions.get(id)
        if (!hit) return 'not_found'
        return hit.userId === userId ? 'owner' : 'forbidden'
      }) as any,
      upsertClientSession: (async (input: any) => {
        sessions.set(input.id, { userId: input.userId, agentId: input.agentId, title: input.title })
        return 'applied'
      }) as any,
    },
    getBridge: () => ({
      pairedTurn: async (turn) => {
        turns.push({ uid: turn.uid, peer: turn.peer, agent: turn.agent, text: turn.text })
        return `reply:${turn.peer}:${turn.agent}`
      },
    }),
  })

  const baseRow: Row = {
    ...row,
    uid: '7',
    platform: 'feishu',
    agent: 'coding-assistant',
    allow_group: true,
    verified_at: new Date(),
    expires_at: null,
  }
  let channel!: Channel
  const replies: string[] = []
  const hub = new ChatHub(
    {
      list: async () => [baseRow],
      current: async () => true,
      replied: async () => {},
    } as unknown as ChatStore,
    dispatch,
    undefined,
    {
      feishu: async (c: Channel) => {
        channel = c
        c.state('online')
        await new Promise<void>((done) => c.signal.addEventListener('abort', () => done()))
      },
    } as Record<Platform, Adapter>,
    () => ({ id: 'app', secret: 'test-only', sender: 'owner' }),
  )

  await hub.start()
  try {
    // 1. DM with sync=true -> queries prefs + primary-session, upserts PG, routes to web-assistant-u7 / main
    await channel.deliver({
      id: 'm1',
      sender: 'owner',
      text: '帮我查一下今天日程',
      reply: async (t) => void replies.push(t),
    })
    assert.equal(turns.length, 1)
    assert.deepEqual(turns[0], {
      uid: 7n,
      peer: 'web-assistant-u7',
      agent: 'main',
      text: '帮我查一下今天日程',
    })
    assert.equal(sessions.get('web-assistant-u7')?.userId, 'c:7')
    assert.equal(replies[0], 'reply:web-assistant-u7:main')
    assert.equal(containerCalls.length, 2)

    // 2. Second DM within 30s hits cache (0 extra container HTTP calls)
    clock += 10_000
    await channel.deliver({
      id: 'm2',
      sender: 'owner',
      text: '第二条消息',
      reply: async (t) => void replies.push(t),
    })
    assert.equal(turns.length, 2)
    assert.equal(turns[1]!.peer, 'web-assistant-u7')
    assert.equal(containerCalls.length, 2)

    // 3. Group message NEVER routes to web-assistant-* and NEVER queries assistant endpoints
    await channel.deliver({
      id: 'm3',
      sender: 'owner',
      group: 'room-1',
      text: '确认',
      reply: async (t) => void replies.push(t),
    })
    assert.equal(turns.length, 3)
    assert.ok(turns[2]!.peer.startsWith('im'))
    assert.equal(turns[2]!.agent, 'coding-assistant')
    assert.equal(containerCalls.length, 2)

    // 4. sync_prefs(false) invalidates/updates cache immediately -> routes back to im<hash>
    bridge.setSyncEnabled('c:7', false)
    await channel.deliver({
      id: 'm4',
      sender: 'owner',
      text: '关掉同步后私聊',
      reply: async (t) => void replies.push(t),
    })
    assert.equal(turns.length, 4)
    assert.ok(turns[3]!.peer.startsWith('im'))
    assert.equal(turns[3]!.agent, 'coding-assistant')
    assert.equal(containerCalls.length, 2)

    // 5. After 30s TTL expiry, re-queries container preferences
    syncPref = true
    clock += 31_000
    await channel.deliver({
      id: 'm5',
      sender: 'owner',
      text: 'TTL过期后再发',
      reply: async (t) => void replies.push(t),
    })
    assert.equal(turns.length, 5)
    assert.equal(turns[4]!.peer, 'web-assistant-u7')
    assert.equal(containerCalls.length, 4)

    // 6. Foreign PG session ownership fails closed and invalidates cache
    sessions.set('web-assistant-u7', { userId: 'c:999', agentId: 'main', title: 'foreign' })
    await assert.rejects(
      dispatch({
        uid: '7',
        peer: 'im-ignored',
        message: 'im-x',
        agent: 'coding-assistant',
        model: 'model-a',
        text: '越权测试',
        title: '私聊',
        group: false,
        signal: new AbortController().signal,
        current: async () => true,
      }),
      /invalid session owner/,
    )
    assert.equal(bridge.peekCache('7'), undefined)
  } finally {
    hub.stop()
  }
})

test('quick confirmation interception: short codes, 0-item guard, risk vs budget confirm_light, and cross-uid isolation', async () => {
  const uid = '2506'
  const expectedCode = (confId: string) =>
    createHash('sha256').update(`2506:${confId}`).digest('hex').slice(0, 4).toUpperCase()
  assert.equal(deriveAssistantConfirmationShortCode('c:2506', 'conf-risk-1'), expectedCode('conf-risk-1'))
  assert.equal(deriveAssistantConfirmationShortCode('2506', 'conf-risk-1'), expectedCode('conf-risk-1'))
  assert.notEqual(
    deriveAssistantConfirmationShortCode('2506', 'conf-risk-1'),
    deriveAssistantConfirmationShortCode('2507', 'conf-risk-1'),
  )

  let syncEnabled = true
  let pendingItems: any[] = []
  const resolveCalls: Array<{ uid: string; path: string; body: unknown }> = []

  const bridge = createAssistantChatBridge({
    requestContainer: async (req) => {
      if (req.pathAndQuery === '/api/assistant/preferences') {
        return { status: 200, data: { ok: true, preferences: { chatAppsSyncEnabled: syncEnabled } } }
      }
      if (req.pathAndQuery === '/api/assistant/inflight?includeCompleted=false') {
        return {
          status: 200,
          data: {
            ok: true,
            health: 'ok',
            runningCount: 0,
            needsUserCount: pendingItems.length,
            unreadCompletedCount: 0,
            items: pendingItems,
            updatedAt: Date.now(),
          },
        }
      }
      if (req.pathAndQuery.startsWith('/api/assistant/confirmations/')) {
        resolveCalls.push({ uid: req.uid, path: req.pathAndQuery, body: req.body })
        const body = req.body as { action: string }
        return {
          status: 200,
          data: {
            ok: true,
            confirmationId: 'conf',
            action: body.action,
            dispatch: {
              ok: true,
              operationId: 'op-1',
              reused: false,
              jobId: 'job-1',
              agentId: 'main',
              status: 'running',
              message: '已派发后台执行',
            },
          },
        }
      }
      if (req.pathAndQuery === '/api/assistant/primary-session') {
        return {
          status: 200,
          data: {
            ok: true,
            sessionId: `web-assistant-${req.uid}`,
            agentId: 'main',
            title: '个人助理',
            mode: 'assistant_orchestrator',
            created: false,
          },
        }
      }
      return { status: 404, data: {} }
    },
  })

  const turns: string[] = []
  const dispatch = createPersonalChatDispatch({
    assistantBridge: bridge,
    storage: {
      verifyClientSessionOwnership: (async () => 'owner') as any,
      upsertClientSession: (async () => 'applied') as any,
    },
    getBridge: () => ({
      pairedTurn: async (turn) => {
        turns.push(`${turn.peer}:${turn.text}`)
        return `llm:${turn.text}`
      },
    }),
  })

  const sendDm = (text: string, user = uid) =>
    dispatch({
      uid: user,
      peer: 'im-legacy',
      message: 'im-1',
      agent: 'main',
      model: 'model-a',
      text,
      title: '微信 · 私聊',
      group: false,
      signal: new AbortController().signal,
      current: async () => true,
    })

  // 1. 0 pending with sync=true: bare "确认"/"取消" must NOT pass through to LLM
  assert.match(await sendDm('确认'), /当前没有待确认事项/)
  assert.match(await sendDm('取消'), /当前没有待确认事项/)
  assert.equal(turns.length, 0)

  // 2. 0 pending with sync=false: bare "确认"/"取消" passes through, but coded or "轻量" blocks
  syncEnabled = false
  bridge.setSyncEnabled(uid, false)
  assert.equal(await sendDm('确认'), 'llm:确认')
  assert.equal(await sendDm('取消'), 'llm:取消')
  assert.equal(turns.length, 2)
  assert.match(await sendDm('确认 A3F9'), /当前没有待确认事项/)
  assert.match(await sendDm('轻量'), /当前没有待确认事项/)
  assert.equal(turns.length, 2)

  // Natural sentence never matches quick confirmation regex
  syncEnabled = true
  bridge.setSyncEnabled(uid, true)
  assert.equal(await sendDm('确认一下明天的会议时间'), 'llm:确认一下明天的会议时间')
  assert.equal(turns.length, 3)

  // 3. Multiple pending items without code -> returns short-code list prompt
  pendingItems = [
    {
      id: 'conf-risk-1',
      confirmationId: 'conf-risk-1',
      confirmationKind: 'risk',
      kind: 'worker',
      agentId: 'ops',
      title: '删除测试集群记录',
      state: 'needs_user',
      liveHint: '高风险',
      startedAt: 1,
      updatedAt: 2,
    },
    {
      id: 'conf-budget-2',
      confirmationId: 'conf-budget-2',
      confirmationKind: 'budget',
      kind: 'worker',
      agentId: 'research',
      title: '深度行业调研',
      state: 'needs_user',
      liveHint: '高消耗',
      startedAt: 1,
      updatedAt: 3,
    },
  ]
  const riskCode = expectedCode('conf-risk-1')
  const budgetCode = expectedCode('conf-budget-2')
  const listMsg = await sendDm('确认')
  assert.match(listMsg, /当前有 2 项待确认/)
  assert.ok(listMsg.includes(riskCode))
  assert.ok(listMsg.includes(budgetCode))
  assert.equal(resolveCalls.length, 0)

  // 4. Unknown code -> rejected cleanly
  const missMsg = await sendDm('确认 FFFF')
  assert.match(missMsg, /未找到确认码 FFFF/)
  assert.equal(resolveCalls.length, 0)

  // 5. Hard reject confirm_light ("轻量") on risk confirmationKind
  const lightRiskMsg = await sendDm(`轻量 ${riskCode}`)
  assert.match(lightRiskMsg, /高风险操作，不支持轻量执行/)
  assert.ok(lightRiskMsg.includes(`确认 ${riskCode}`))
  assert.equal(resolveCalls.length, 0)

  // 6. confirm_light allowed on budget (supports lowercase hex code)
  const lightBudgetMsg = await sendDm(`轻量 ${budgetCode.toLowerCase()}`)
  assert.match(lightBudgetMsg, /已切换为轻量执行/)
  assert.equal(resolveCalls.length, 1)
  assert.deepEqual(resolveCalls[0], {
    uid: '2506',
    path: '/api/assistant/confirmations/conf-budget-2/resolve',
    body: { action: 'confirm_light' },
  })

  // 7. Single remaining risk item can be confirmed or cancelled without code; "轻量" still rejected
  pendingItems = [pendingItems[0]!]
  assert.match(await sendDm('轻量'), /高风险操作，不支持轻量执行/)
  assert.equal(resolveCalls.length, 1)
  assert.match(await sendDm('确认'), /已确认执行/)
  assert.deepEqual(resolveCalls[1], {
    uid: '2506',
    path: '/api/assistant/confirmations/conf-risk-1/resolve',
    body: { action: 'confirm' },
  })
  assert.match(await sendDm('取消'), /已取消/)
  assert.deepEqual(resolveCalls[2], {
    uid: '2506',
    path: '/api/assistant/confirmations/conf-risk-1/resolve',
    body: { action: 'cancel' },
  })

  // 8. Cross-uid isolation: uid 2507 keeps independent preference cache and short codes
  syncEnabled = false
  assert.equal(await sendDm('普通消息', '2507'), 'llm:普通消息')
  assert.equal(bridge.peekCache('2506')?.sync, true)
  assert.equal(bridge.peekCache('2507')?.sync, false)
})

test('sendAssistantPush: 5-channel idempotent DM delivery, single-channel soft degradation, cross-uid isolation, and onTaskFinal primary skip', async (t) => {
  const allPlatforms: Platform[] = ['wechat', 'qq', 'wecom', 'feishu', 'dingtalk']
  const rows: Row[] = [
    ...allPlatforms.map((platform, idx) => ({
      ...row,
      uid: '7',
      platform,
      revision: `00000000-0000-0000-0000-00000000000${idx + 1}`,
      notify: false, // independent from legacy 30s toggle
      verified_at: new Date(),
      expires_at: null,
    })),
    {
      ...row,
      uid: '8',
      platform: 'wechat',
      revision: '00000000-0000-0000-0000-000000000099',
      notify: true,
      verified_at: new Date(),
      expires_at: null,
    },
  ]

  const claimCalls: string[] = []
  const store = {
    list: async () => rows,
    current: async () => true,
    claimNotice: async (_r: Row, peer: string) => {
      claimCalls.push(peer)
      return false
    },
  } as unknown as ChatStore

  const sentByTarget = new Map<string, string[]>()
  const failPlatforms = new Set<Platform>()
  const makeAdapter = (p: Platform): Adapter => async (c: Channel) => {
    const targetKey = `${c.bot.id}:${p}`
    c.notify(async (text) => {
      if (failPlatforms.has(p)) throw new Error(`${p} token expired`)
      const arr = sentByTarget.get(targetKey) ?? []
      arr.push(text)
      sentByTarget.set(targetKey, arr)
    })
    c.state('online')
    await new Promise<void>((done) => c.signal.addEventListener('abort', () => done()))
  }

  const hub = new ChatHub(
    store,
    async () => '',
    undefined,
    {
      wechat: makeAdapter('wechat'),
      qq: makeAdapter('qq'),
      wecom: makeAdapter('wecom'),
      feishu: makeAdapter('feishu'),
      dingtalk: makeAdapter('dingtalk'),
    },
    (r) => ({ id: r.uid, secret: 'test-only', sender: `owner-${r.uid}` }),
  )

  await hub.start()
  try {
    // 1. All 5 channels of uid 7 receive push; uid 8 receives nothing
    assert.equal(await hub.sendAssistantPush('7', 'cb-1', '任务已完成'), 5)
    for (const p of allPlatforms) {
      assert.deepEqual(sentByTarget.get(`7:${p}`), ['任务已完成'])
    }
    assert.equal(sentByTarget.get('8:wechat'), undefined)

    // 2. Duplicate outboundId is idempotently deduplicated
    assert.equal(await hub.sendAssistantPush('7', 'cb-1', '任务已完成'), 0)
    for (const p of allPlatforms) {
      assert.equal(sentByTarget.get(`7:${p}`)?.length, 1)
    }

    // 3. Soft degradation when wecom & feishu fail: other 3 still succeed; failed channels record lastError & can retry
    failPlatforms.add('wecom')
    failPlatforms.add('feishu')
    assert.equal(await hub.sendAssistantPush('7', 'conf-2', '需要确认 [A3F9]'), 3)
    assert.deepEqual(sentByTarget.get('7:wechat'), ['任务已完成', '需要确认 [A3F9]'])
    assert.deepEqual(sentByTarget.get('7:qq'), ['任务已完成', '需要确认 [A3F9]'])
    assert.deepEqual(sentByTarget.get('7:dingtalk'), ['任务已完成', '需要确认 [A3F9]'])
    assert.deepEqual(sentByTarget.get('7:wecom'), ['任务已完成'])
    assert.deepEqual(sentByTarget.get('7:feishu'), ['任务已完成'])

    const view = await hub.list('7')
    assert.ok(view.find((v) => v.platform === 'wecom')?.error)
    assert.ok(view.find((v) => v.platform === 'feishu')?.error)
    assert.equal(view.find((v) => v.platform === 'wechat')?.error, undefined)

    // Recover failed channels and retry same outboundId: only wecom & feishu deliver, no double send to others
    failPlatforms.delete('wecom')
    failPlatforms.delete('feishu')
    assert.equal(await hub.sendAssistantPush('7', 'conf-2', '需要确认 [A3F9]'), 2)
    assert.deepEqual(sentByTarget.get('7:wecom'), ['任务已完成', '需要确认 [A3F9]'])
    assert.deepEqual(sentByTarget.get('7:feishu'), ['任务已完成', '需要确认 [A3F9]'])
    assert.equal(sentByTarget.get('7:wechat')?.length, 2)

    const viewAfter = await hub.list('7')
    assert.equal(viewAfter.find((v) => v.platform === 'wecom')?.error, undefined)
    assert.equal(viewAfter.find((v) => v.platform === 'feishu')?.error, undefined)

    // 4. onTaskFinal skips primary web-assistant-* sessions to prevent duplicate push
    // uid 8 has an enabled, verified channel. uid 7 has notifications disabled
    // and would pass even if the primary-session guard were removed.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    hub.onTaskFinal('8', 'web-assistant-abc', 'cmid-1')
    hub.onTaskFinal('8', 'web-other', 'cmid-2')
    t.mock.timers.tick(2_999)
    assert.deepEqual(claimCalls, [])
    t.mock.timers.tick(1)
    assert.deepEqual(claimCalls, ['web-other'])
  } finally {
    hub.stop()
  }
})

test('requestUserAssistantContainer wakes sleeping container via dockerEnsureRunning and handles resolve errors gracefully', async () => {
  const psk = Buffer.from('secret-psk-bytes')
  const ensured: bigint[] = []
  let attempts = 0
  const reply = await requestUserAssistantContainer(
    {
      v3Deps: { selfHostId: 'self' } as any,
      mailerBridgeAuthority: { bridgeSecret: 'bridge-sec' } as any,
      dockerEnsureRunning: async (uid) => {
        ensured.push(uid)
        return { host: '172.31.0.2', port: 18790, tunnel: { hostId: 'h', containerInternalId: 'c', nodeAgent: { psk } as any } }
      },
    },
    { uid: 'c:2506', method: 'GET', pathAndQuery: '/api/assistant/preferences' },
    async () => {
      attempts++
      if (attempts === 1) {
        throw new ContainerInternalRequestError('CONTAINER_NOT_RUNNING', 503, 'sleeping')
      }
      return {
        status: 200,
        headers: {},
        body: Buffer.from(JSON.stringify({ ok: true, preferences: { chatAppsSyncEnabled: true } })),
      }
    },
  )
  assert.deepEqual(ensured, [2506n])
  assert.equal(attempts, 2)
  assert.equal(psk.every((b) => b === 0), true)
  assert.equal(reply.status, 200)
  assert.equal((reply.data as any).preferences.chatAppsSyncEnabled, true)

  // Verify resolve error mapping (409 already resolved / 410 expired)
  let resolveStatus = 409
  let resolveCode = 'CONFIRMATION_ALREADY_RESOLVED'
  const errBridge = createAssistantChatBridge({
    requestContainer: async (req) => {
      if (req.pathAndQuery === '/api/assistant/preferences') {
        return { status: 200, data: { ok: true, preferences: { chatAppsSyncEnabled: true } } }
      }
      if (req.pathAndQuery === '/api/assistant/inflight?includeCompleted=false') {
        return {
          status: 200,
          data: {
            ok: true,
            items: [
              {
                id: 'c1',
                confirmationId: 'c1',
                confirmationKind: 'risk',
                kind: 'worker',
                agentId: 'main',
                title: '操作',
                state: 'needs_user',
                liveHint: '',
                startedAt: 1,
                updatedAt: 2,
              },
            ],
          },
        }
      }
      return { status: resolveStatus, data: { ok: false, code: resolveCode } }
    },
  })
  const r1 = await errBridge.handleInbound({
    uid: '2506',
    peer: 'im-1',
    message: 'm1',
    agent: 'main',
    model: 'm',
    text: '确认',
    title: '私聊',
    group: false,
    signal: new AbortController().signal,
    current: async () => true,
  })
  assert.equal(r1.kind, 'reply')
  if (r1.kind === 'reply') assert.match(r1.text, /已被处理/)

  resolveStatus = 410
  resolveCode = 'CONFIRMATION_EXPIRED'
  const r2 = await errBridge.handleInbound({
    uid: '2506',
    peer: 'im-1',
    message: 'm2',
    agent: 'main',
    model: 'm',
    text: '确认',
    title: '私聊',
    group: false,
    signal: new AbortController().signal,
    current: async () => true,
  })
  assert.equal(r2.kind, 'reply')
  if (r2.kind === 'reply') assert.match(r2.text, /已过期/)
})

test('createPersonalChatDispatch skips assistantBridge when assistantModeEnabled returns false', async () => {
  let bridgeCalled = false
  const turns: Array<{ uid: bigint; peer: string; text: string }> = []
  const dispatch = createPersonalChatDispatch({
    assistantBridge: {
      handleInbound: async () => {
        bridgeCalled = true
        return { kind: 'reply', text: 'should-not-intercept' }
      },
      invalidate: () => {},
    },
    storage: {
      verifyClientSessionOwnership: async () => 'owner',
      upsertClientSession: (async () => 'applied') as any,
    },
    getBridge: () => ({
      pairedTurn: async (turn) => {
        turns.push({ uid: turn.uid, peer: turn.peer, text: turn.text })
        return 'commercial-ok'
      },
    }),
    assistantModeEnabled: () => false,
  })

  const reply = await dispatch({
    uid: '42',
    peer: 'chatapp:wecom:42',
    message: 'm-comm-1',
    agent: 'main',
    model: 'deepseek-v4-flash',
    text: '确认',
    title: '企业微信',
    group: false,
    signal: new AbortController().signal,
    current: async () => true,
  })
  assert.equal(bridgeCalled, false)
  assert.equal(reply, 'commercial-ok')
  assert.deepEqual(turns, [{ uid: 42n, peer: 'chatapp:wecom:42', text: '确认' }])
})
