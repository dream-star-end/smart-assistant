/**
 * W1 cron 送达置顶:显式通道先于 QQ/微信自动瀑布。
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/cronDeliver.test.ts
 */
import * as assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { markSocketBrowserPresence } from '../askUserDisconnectedDetach.js'
import { cronDeliveryId, type CronJob } from '../cron.js'
import {
  deliverCronOutput,
  type CronDeliverDeps,
  type CronLastActive,
  type CronOutboundMessage,
} from '../cronDeliver.js'
import type { ProactiveDeliveryResult } from '../v3WechatProactive.js'
import type { V3WechatOutboundConfig } from '../v3WechatOutbound.js'

const CFG: V3WechatOutboundConfig = { baseUrl: 'http://master', bearer: 'tok' }
const NOW = 1_700_000_000_000
const JOB: CronJob = {
  id: 'remind-abc-1',
  schedule: '0 9 * * *',
  agent: 'main',
  prompt: 'p',
  deliver: 'webchat',
  label: '早报',
}

function lastActiveWebchat(overrides: Partial<CronLastActive> = {}): CronLastActive {
  return {
    channel: 'webchat',
    peerId: 'peer-1',
    sessionKey: 'sess-1',
    userId: '3',
    at: NOW - 60_000,
    ...overrides,
  }
}

function makeDeps(opts: {
  lastActive?: CronLastActive
  onlinePeer?: boolean
  extraClients?: Array<{ send(data: string): void }>
  channels?: CronDeliverDeps['channels']
  qq?: ProactiveDeliveryResult
  wechat?: ProactiveDeliveryResult
  inbox?: (args: { deliveryKey: string; title: string; bodyMd: string }) => Promise<boolean>
}): {
  deps: CronDeliverDeps
  calls: {
    qq: number
    wechat: number
    deliver: number
    deliveredMsgs: CronOutboundMessage[]
    adapter: string[]
    inbox: Array<{ deliveryKey: string; title: string; bodyMd: string }>
    broadcast: string[]
  }
} {
  const calls = {
    qq: 0,
    wechat: 0,
    deliver: 0,
    deliveredMsgs: [] as CronOutboundMessage[],
    adapter: [] as string[],
    inbox: [] as Array<{ deliveryKey: string; title: string; bodyMd: string }>,
    broadcast: [] as string[],
  }
  const clientsByPeer = new Map<string, Set<{ send(data: string): void }>>()
  if (opts.onlinePeer) {
    clientsByPeer.set('3:webchat:peer-1', new Set([{ send: (data) => { calls.broadcast.push(data) } }]))
  }
  if (opts.extraClients?.length) {
    clientsByPeer.set('9:webchat:other', new Set(opts.extraClients.map((ws) => ({
      send: (data: string) => {
        calls.broadcast.push(data)
        ws.send(data)
      },
    }))))
  }
  const lastActiveChannel = new Map<string, CronLastActive>()
  if (opts.lastActive) lastActiveChannel.set('main', opts.lastActive)

  const deps: CronDeliverDeps = {
    lastActiveChannel,
    clientsByPeer,
    channels: opts.channels ?? new Map(),
    deliver: (msg) => {
      calls.deliver++
      calls.deliveredMsgs.push(msg)
    },
    makePeerKey: (userId, channel, peerId) => `${userId}:${channel}:${peerId}`,
    now: () => NOW,
    qqProactiveCfg: opts.qq ? CFG : null,
    wechatProactiveCfg: opts.wechat ? CFG : null,
    sendQqProactive: async () => {
      calls.qq++
      return opts.qq ?? { kind: 'fallback', marked: false }
    },
    sendWechatProactive: async () => {
      calls.wechat++
      return opts.wechat ?? { kind: 'fallback', marked: false }
    },
    postInboxDurable: async (args) => {
      calls.inbox.push({ deliveryKey: args.deliveryKey, title: args.title, bodyMd: args.bodyMd })
      return opts.inbox ? opts.inbox(args) : true
    },
  }
  return { deps, calls }
}

describe('deliverCronOutput — 显式通道置顶与 QQ 定时提醒直达', () => {
  it('显式 webchat 在线命中时仍推送已启用的 QQ 提醒，同时保留网页投递且不触微信/站内信', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
      qq: { kind: 'delivered' },
      wechat: { kind: 'delivered' },
    })
    await deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.web' }, deps)
    assert.equal(calls.qq, 1)
    assert.equal(calls.deliver, 1)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.inbox.length, 0)
  })

  it('显式 webchat 在线且 QQ 返回 fallback(未开启/未绑定) → 正常落网页，不触微信/站内信', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
      qq: { kind: 'fallback', marked: false },
      wechat: { kind: 'delivered' },
    })
    await deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.web-qq-off' }, deps)
    assert.equal(calls.qq, 1)
    assert.equal(calls.deliver, 1)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.inbox.length, 0)
  })

  it('显式 webchat 在线但 QQ retryable 失败 → 立即上抛重试，不提前重复写网页', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
      qq: { kind: 'failure', retryable: true, code: 'QQ_MASTER_UNAVAILABLE' },
      wechat: { kind: 'delivered' },
    })
    await assert.rejects(
      () => deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.web-qq-retry' }, deps),
      (err: unknown) =>
        err instanceof Error &&
        (err as Error & { code?: string; retryable?: boolean }).code === 'QQ_MASTER_UNAVAILABLE' &&
        (err as Error & { retryable?: boolean }).retryable === true,
    )
    assert.equal(calls.qq, 1)
    assert.equal(calls.deliver, 0)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.inbox.length, 0)
  })

  it('显式 telegram 成功不触 QQ/微信', async () => {
    const channels = new Map<string, { send(value: unknown): Promise<void> }>()
    channels.set('telegram', {
      send: async () => { /* delivered */ },
    })
    const { deps, calls } = makeDeps({
      channels,
      qq: { kind: 'delivered' },
      wechat: { kind: 'delivered' },
    })
    const tracked = channels.get('telegram')!
    channels.set('telegram', {
      send: async (value) => {
        calls.adapter.push('telegram')
        await tracked.send(value)
      },
    })
    await deliverCronOutput('hello', { ...JOB, deliver: 'telegram' }, { dueMinuteKey: 1, deliveryId: 'cron.tg' }, deps)
    assert.deepEqual(calls.adapter, ['telegram'])
    assert.equal(calls.qq, 0)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.deliver, 0)
    assert.equal(calls.inbox.length, 0)
  })

  it('显式 adapter 已注册但发送失败 → 异常上抛,不回落、不落站内信', async () => {
    const channels = new Map<string, { send(value: unknown): Promise<void> }>()
    channels.set('telegram', {
      send: async () => { throw new Error('telegram down') },
    })
    const { deps, calls } = makeDeps({
      channels,
      qq: { kind: 'failure', retryable: true, code: 'QQ_TRANSPORT_FAILED' },
      wechat: { kind: 'delivered' },
    })
    await assert.rejects(
      () => deliverCronOutput('hello', { ...JOB, deliver: 'telegram' }, { dueMinuteKey: 1, deliveryId: 'cron.tg-fail' }, deps),
      /telegram down/,
    )
    assert.equal(calls.qq, 0)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.inbox.length, 0)
  })

  it('显式通道未注册才回落自动瀑布,QQ retryable 仍上抛', async () => {
    const { deps, calls } = makeDeps({
      qq: { kind: 'failure', retryable: true, code: 'QQ_TRANSPORT_FAILED' },
      wechat: { kind: 'delivered' },
    })
    await assert.rejects(
      () => deliverCronOutput('hello', { ...JOB, deliver: 'telegram' }, { dueMinuteKey: 1, deliveryId: 'cron.tg-unreg' }, deps),
      (err: unknown) =>
        err instanceof Error &&
        (err as Error & { code?: string; retryable?: boolean }).code === 'QQ_TRANSPORT_FAILED' &&
        (err as Error & { retryable?: boolean }).retryable === true,
    )
    assert.equal(calls.qq, 1)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.inbox.length, 0)
  })

  it('显式 webchat 离线后微信 retryable 仍上抛', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: false,
      qq: { kind: 'fallback', marked: false },
      wechat: { kind: 'failure', retryable: true, code: 'WECHAT_MASTER_UNAVAILABLE' },
    })
    await assert.rejects(
      () => deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.wx' }, deps),
      (err: unknown) =>
        err instanceof Error &&
        (err as Error & { code?: string; retryable?: boolean }).code === 'WECHAT_MASTER_UNAVAILABLE' &&
        (err as Error & { retryable?: boolean }).retryable === true,
    )
    assert.equal(calls.qq, 1)
    assert.equal(calls.wechat, 1)
    assert.equal(calls.inbox.length, 0)
  })

  it('全部不可达 → inbox durable 且同 deliveryKey 幂等', async () => {
    const { deps, calls } = makeDeps({})
    const deliveryId = cronDeliveryId(JOB.id, 42)
    await deliverCronOutput('body-one', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 42, deliveryId }, deps)
    await deliverCronOutput('body-one', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 42, deliveryId }, deps)
    assert.equal(calls.inbox.length, 2)
    assert.equal(calls.inbox[0]!.deliveryKey, deliveryId)
    assert.equal(calls.inbox[1]!.deliveryKey, deliveryId)
    assert.equal(calls.inbox[0]!.bodyMd, 'body-one')
    assert.equal(calls.inbox[0]!.title, '早报')
    assert.equal(calls.qq, 0)
    assert.equal(calls.wechat, 0)
  })

  it('显式 webchat 广播命中且 QQ 推送成功后不再兜底站内信', async () => {
    const { deps, calls } = makeDeps({
      extraClients: [{ send: () => {} }],
      qq: { kind: 'delivered' },
    })
    await deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.bc' }, deps)
    assert.ok(calls.broadcast.length > 0)
    assert.equal(calls.qq, 1)
    assert.equal(calls.inbox.length, 0)
  })

  it('微信会话过期标注后 lastActive webchat 仍走 deliver()', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
      wechat: { kind: 'fallback', marked: true },
    })
    // 无显式通道(空)走自动瀑布,模拟状态通知之外的「未设 deliver」不会发生;
    // 这里用一个未注册 adapter 名迫使显式失败再回落。
    await deliverCronOutput(
      'raw',
      { ...JOB, deliver: 'missing-adapter' },
      { dueMinuteKey: 1, deliveryId: 'cron.marked' },
      deps,
    )
    assert.equal(calls.wechat, 1)
    assert.equal(calls.deliver, 1)
    assert.equal(calls.inbox.length, 0)
  })
})

describe('deliverCronOutput — heartbeat 永不注入 webchat', () => {
  const HEARTBEAT: CronJob = {
    id: 'heartbeat',
    schedule: '13 */4 * * *',
    agent: 'main',
    prompt: 'p',
    deliver: 'webchat',
    heartbeat: true,
    label: 'heartbeat',
  }
  const MATTER = '有一件待办：明天要交稿，请确认是否还要跟进。'

  it('heartbeat 有真实产出且 webchat 在线 → 零 webchat outbound,落站内信', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
      extraClients: [{ send: () => {} }],
      qq: { kind: 'delivered' },
      wechat: { kind: 'delivered' },
    })
    await deliverCronOutput(MATTER, HEARTBEAT, { dueMinuteKey: 1, deliveryId: 'cron.hb-online' }, deps)
    assert.equal(calls.deliver, 0, 'tryLastActiveWebchat must not fire')
    assert.equal(calls.broadcast.length, 0, 'broadcastWebchat must not fire')
    assert.equal(calls.qq, 0, 'heartbeat is not user-initiated; QQ stays gated')
    assert.equal(calls.wechat, 0, 'heartbeat is not user-initiated; WeChat stays gated')
    assert.equal(calls.inbox.length, 1)
    assert.equal(calls.inbox[0]!.bodyMd, MATTER)
    assert.equal(calls.inbox[0]!.title, 'heartbeat')
    assert.equal(calls.inbox[0]!.deliveryKey, 'cron.hb-online')
  })

  it('heartbeat 全通道仅站内信可用 → postInboxDurable', async () => {
    const { deps, calls } = makeDeps({})
    await deliverCronOutput(MATTER, HEARTBEAT, { dueMinuteKey: 2, deliveryId: 'cron.hb-inbox' }, deps)
    assert.equal(calls.deliver, 0)
    assert.equal(calls.broadcast.length, 0)
    assert.equal(calls.qq, 0)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.inbox.length, 1)
    assert.equal(calls.inbox[0]!.bodyMd, MATTER)
    assert.equal(calls.inbox[0]!.deliveryKey, 'cron.hb-inbox')
  })

  it('非 heartbeat 显式 webchat 在线仍注入 lastActive 会话并同步已启用的 QQ 提醒', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
      qq: { kind: 'delivered' },
      wechat: { kind: 'delivered' },
    })
    await deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.web-reg' }, deps)
    assert.equal(calls.deliver, 1)
    assert.equal(calls.qq, 1)
    assert.equal(calls.wechat, 0)
    assert.equal(calls.inbox.length, 0)
  })
})

describe('deliverCronOutput — OCV5-1728 container-link 幽灵在线过滤与同 socket 去重', () => {
  it('container-link 唯一 peer 已 detach(如 QQ 临时会话结束)且 QQ 提醒开启 → 不误判网页在线，直达 QQ 不落站内信', async () => {
    const sentFrames: string[] = []
    const sharedLinkWs = { readyState: 1, send: (data: string) => { sentFrames.push(data) } }
    const peerKey = 'default:webchat:imc24e937d2036cac375778143c6de'
    markSocketBrowserPresence(sharedLinkWs, peerKey, false)

    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat({
        userId: 'default',
        peerId: 'imc24e937d2036cac375778143c6de',
        sessionKey: 'agent:main:webchat:dm:imc24e937d2036cac375778143c6de',
      }),
      qq: { kind: 'delivered' },
    })
    deps.clientsByPeer.set(peerKey, new Set([sharedLinkWs]))

    await deliverCronOutput('⏰ 提醒: 该睡觉了', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.qq-im' }, deps)
    assert.equal(calls.qq, 1)
    assert.equal(calls.deliver, 0, 'detached container-link peer must not trigger tryLastActiveWebchat')
    assert.equal(sentFrames.length, 0, 'detached container-link peer must not trigger broadcastWebchat')
    assert.equal(calls.inbox.length, 0)
  })

  it('container-link 所有 peer 均已 detach 且 QQ 未启用 → 判定离线并落站内信兜底', async () => {
    const sentFrames: string[] = []
    const sharedLinkWs = { readyState: 1, send: (data: string) => { sentFrames.push(data) } }
    const peerKey = 'default:webchat:web-closed-tab'
    markSocketBrowserPresence(sharedLinkWs, peerKey, false)

    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat({
        userId: 'default',
        peerId: 'web-closed-tab',
        sessionKey: 'agent:main:webchat:dm:web-closed-tab',
      }),
      qq: { kind: 'fallback', marked: false },
    })
    deps.clientsByPeer.set(peerKey, new Set([sharedLinkWs]))

    await deliverCronOutput('body-offline', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 2, deliveryId: 'cron.detached-inbox' }, deps)
    assert.equal(calls.qq, 1)
    assert.equal(calls.deliver, 0)
    assert.equal(sentFrames.length, 0)
    assert.equal(calls.inbox.length, 1)
    assert.equal(calls.inbox[0]!.deliveryKey, 'cron.detached-inbox')
  })

  it('lastActive 已 detach 但共享 container-link 上有多个在线网页 peer → 跳过 dead lastActive 且广播按物理 socket 去重仅发 1 次', async () => {
    const sentFrames: string[] = []
    const sharedLinkWs = { readyState: 1, send: (data: string) => { sentFrames.push(data) } }
    const detachedImPeer = 'default:webchat:imc24e937d2036cac375778143c6de'
    const liveTabA = 'default:webchat:web-tab-a'
    const liveTabB = 'default:webchat:web-tab-b'
    markSocketBrowserPresence(sharedLinkWs, detachedImPeer, false)
    markSocketBrowserPresence(sharedLinkWs, liveTabA, true)
    markSocketBrowserPresence(sharedLinkWs, liveTabB, true)

    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat({
        userId: 'default',
        peerId: 'imc24e937d2036cac375778143c6de',
        sessionKey: 'agent:main:webchat:dm:imc24e937d2036cac375778143c6de',
      }),
      qq: { kind: 'delivered' },
    })
    deps.clientsByPeer.set(detachedImPeer, new Set([sharedLinkWs]))
    deps.clientsByPeer.set(liveTabA, new Set([sharedLinkWs]))
    deps.clientsByPeer.set(liveTabB, new Set([sharedLinkWs]))

    await deliverCronOutput('⏰ 提醒: 该睡觉了', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 3, deliveryId: 'cron.dedup-ws' }, deps)
    assert.equal(calls.qq, 1)
    assert.equal(calls.deliver, 0)
    assert.equal(sentFrames.length, 1, 'shared container-link socket must receive only 1 broadcast frame')
    assert.equal(calls.inbox.length, 0)
  })
})

describe('deliverCronOutput — OCV5-1012 确定性 block.messageId', () => {
  it('tryLastActiveWebchat 路径附带确定性 cron:<stableDeliveryId> messageId', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
    })
    await deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 1, deliveryId: 'cron.det-1' }, deps)
    assert.equal(calls.deliveredMsgs.length, 1)
    assert.equal(calls.deliveredMsgs[0]!.blocks[0]!.messageId, 'cron:cron.det-1')
    assert.equal(calls.deliveredMsgs[0]!.cronJob.id, JOB.id)
  })

  it('broadcastWebchat 路径附带确定性 cron:<stableDeliveryId> messageId', async () => {
    const { deps, calls } = makeDeps({
      extraClients: [{ send: () => {} }],
    })
    await deliverCronOutput('hello', { ...JOB, deliver: 'webchat' }, { dueMinuteKey: 2, deliveryId: 'cron.det-bc' }, deps)
    assert.equal(calls.broadcast.length, 1)
    const parsed = JSON.parse(calls.broadcast[0]!) as CronOutboundMessage
    assert.equal(parsed.blocks[0]!.messageId, 'cron:cron.det-bc')
    assert.equal(parsed.cronJob.id, JOB.id)
  })

  it('缺省 delivery 时基于 job/text/minute 生成同一确定性 messageId', async () => {
    const { deps, calls } = makeDeps({
      lastActive: lastActiveWebchat(),
      onlinePeer: true,
    })
    await deliverCronOutput('same-body', { ...JOB, deliver: 'webchat' }, undefined, deps)
    await deliverCronOutput('same-body', { ...JOB, deliver: 'webchat' }, undefined, deps)
    assert.equal(calls.deliveredMsgs.length, 2)
    const expected = `cron:${cronDeliveryId(`${JOB.id}:same-body`, Math.floor(NOW / 60_000))}`
    assert.equal(calls.deliveredMsgs[0]!.blocks[0]!.messageId, expected)
    assert.equal(calls.deliveredMsgs[1]!.blocks[0]!.messageId, expected)
  })
})
