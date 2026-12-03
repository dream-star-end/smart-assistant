/**
 * OCV5-1012: cron sideband isolation in wsConnection deliver() and autoResumeFromHello().
 *
 * Run: npx tsx --test packages/gateway/src/__tests__/cronWsSideband.test.ts
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { OutboundMessage } from '@openclaude/protocol'
import { OutboundRingBuffer } from '../outboundRing.js'
import { autoResumeFromHello, deliver, type WsConnectionHost } from '../wsConnection.js'
import { deliverCronOutput, type CronDeliverDeps } from '../cronDeliver.js'
import type { CronJob } from '../cron.js'

function makeWs() {
  const sent: string[] = []
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const ws = {
    readyState: 1,
    OPEN: 1,
    send: (data: string) => {
      sent.push(data)
    },
    once: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
    },
  }
  return { ws, sent }
}

function makeHost(opts: {
  ring: OutboundRingBuffer
  sessionKey: string
  peerId: string
  runningClientMessageId?: string
  liveSockets?: Array<{ send(data: string): void }>
}): WsConnectionHost {
  const clientsByPeer = new Map<string, Set<{ send(data: string): void }>>()
  if (opts.liveSockets?.length) {
    clientsByPeer.set(`u1:webchat:${opts.peerId}`, new Set(opts.liveSockets))
  }
  const session = {
    sessionKey: opts.sessionKey,
    agentId: 'main',
    channel: 'webchat',
    peerId: opts.peerId,
    userId: 'u1',
    _runningClientMessageId: opts.runningClientMessageId,
    _activeTurnCount: opts.runningClientMessageId ? 1 : 0,
    _activeClientTurnCount: opts.runningClientMessageId ? 1 : 0,
    currentTurnStatus: null,
    runner: { isRunning: Boolean(opts.runningClientMessageId) },
  }
  return {
    _activeTurnReplaysServed: new WeakMap(),
    _outboundRing: opts.ring,
    _pendingPermissions: new Map(),
    _recordRingEvictions: () => {},
    clientsByPeer,
    getWsUserId: () => 'u1',
    lastActiveChannel: new Map(),
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    sessions: {
      getByKey: (k: string) => (k === opts.sessionKey ? session : undefined),
      getResumableKeys: () => [],
    },
  } as unknown as WsConnectionHost
}

describe('OCV5-1012: cron sideband deliver & replay isolation', () => {
  const sessionKey = 'agent:main:webchat:dm:peer-1'
  const peerId = 'peer-1'

  it('deliver() never rebinds cronJob outbound.message to openTurnClientMessageId and strips residual clientMessageId', () => {
    const ring = new OutboundRingBuffer()
    ring.beginActiveTurn(sessionKey, 'm-user-active')
    const liveSent: string[] = []
    const host = makeHost({
      ring,
      sessionKey,
      peerId,
      runningClientMessageId: 'm-user-active',
      liveSockets: [{ send: (d) => liveSent.push(d) }],
    })

    // 1) Cron frame without clientMessageId during an active turn
    deliver.call(host, {
      type: 'outbound.message',
      sessionKey,
      channel: 'webchat',
      peer: { id: peerId, kind: 'dm' },
      blocks: [{ kind: 'text', text: '⏰ 提醒\n\n喝水', messageId: 'cron:cron.1' }],
      isFinal: true,
      cronJob: { id: 'remind-1', heartbeat: false, label: '提醒' },
      _userId: 'u1',
    } as unknown as OutboundMessage)

    // 2) Cron frame with stale residual clientMessageId
    deliver.call(host, {
      type: 'outbound.message',
      sessionKey,
      channel: 'webchat',
      peer: { id: peerId, kind: 'dm' },
      clientMessageId: 'm-user-stale',
      blocks: [{ kind: 'text', text: '⏰ 提醒\n\n开会', messageId: 'cron:cron.2' }],
      isFinal: true,
      cronJob: { id: 'remind-2', heartbeat: false, label: '提醒2' },
      _userId: 'u1',
    } as unknown as OutboundMessage)

    // 3) Ordinary non-cron frame without clientMessageId still rebinds to openTurnClientMessageId
    deliver.call(host, {
      type: 'outbound.message',
      sessionKey,
      channel: 'webchat',
      peer: { id: peerId, kind: 'dm' },
      blocks: [{ kind: 'text', text: '主回合流式回复' }],
      isFinal: false,
      _userId: 'u1',
    } as unknown as OutboundMessage)

    assert.equal(liveSent.length, 3)
    const f1 = JSON.parse(liveSent[0]!)
    const f2 = JSON.parse(liveSent[1]!)
    const f3 = JSON.parse(liveSent[2]!)

    assert.equal(f1.clientMessageId, undefined, 'cron frame must not bind to active turn')
    assert.equal(f1.cronJob.id, 'remind-1')
    assert.equal(f1.blocks[0].messageId, 'cron:cron.1')

    assert.equal(f2.clientMessageId, undefined, 'residual clientMessageId on cron frame must be deleted')
    assert.equal(f2.cronJob.id, 'remind-2')

    assert.equal(f3.clientMessageId, 'm-user-active', 'ordinary frame must still rebind to active turn')
  })

  it('autoResumeFromHello active-turn replay excludes cron sideband while cursor replay delivers missed cron pushes', async () => {
    const ring = new OutboundRingBuffer()
    const preSeq = ring.nextSeq(sessionKey)
    ring.store(
      sessionKey,
      preSeq,
      Date.now(),
      JSON.stringify({
        type: 'outbound.message',
        sessionKey,
        channel: 'webchat',
        peer: { id: peerId, kind: 'dm' },
        clientMessageId: 'm-prev-turn',
        blocks: [{ kind: 'text', text: 'prev' }],
        isFinal: true,
        frameSeq: preSeq,
      }),
    )

    ring.beginActiveTurn(sessionKey, 'm-user-active')
    const liveSent: string[] = []
    const host = makeHost({
      ring,
      sessionKey,
      peerId,
      runningClientMessageId: 'm-user-active',
      liveSockets: [{ send: (d) => liveSent.push(d) }],
    })

    // Active turn chunk 1
    deliver.call(host, {
      type: 'outbound.message',
      sessionKey,
      channel: 'webchat',
      peer: { id: peerId, kind: 'dm' },
      clientMessageId: 'm-user-active',
      blocks: [{ kind: 'text', text: '正在处理工具…' }],
      isFinal: false,
      _userId: 'u1',
    } as unknown as OutboundMessage)

    // Interleaved cron push via deliverCronOutput
    const job: CronJob = {
      id: 'remind-mid-turn',
      schedule: '0 9 * * *',
      agent: 'main',
      prompt: 'p',
      deliver: 'webchat',
      label: '站会提醒',
    }
    const deps: CronDeliverDeps = {
      lastActiveChannel: new Map([
        ['main', { channel: 'webchat', peerId, sessionKey, userId: 'u1', at: Date.now() }],
      ]),
      clientsByPeer: host.clientsByPeer as unknown as CronDeliverDeps['clientsByPeer'],
      channels: new Map(),
      deliver: (msg) => deliver.call(host, msg as unknown as OutboundMessage),
      makePeerKey: (userId, channel, p) => `${userId}:${channel}:${p}`,
      qqProactiveCfg: null,
      wechatProactiveCfg: null,
      sendQqProactive: async () => ({ kind: 'fallback', marked: false }),
      sendWechatProactive: async () => ({ kind: 'fallback', marked: false }),
      postInboxDurable: async () => true,
    }
    await deliverCronOutput('该开早会了', job, { dueMinuteKey: 100, deliveryId: 'cron.mid-1' }, deps)

    // Active turn chunk 2
    deliver.call(host, {
      type: 'outbound.message',
      sessionKey,
      channel: 'webchat',
      peer: { id: peerId, kind: 'dm' },
      clientMessageId: 'm-user-active',
      blocks: [{ kind: 'text', text: '工具执行完成。' }],
      isFinal: false,
      _userId: 'u1',
    } as unknown as OutboundMessage)

    // Non-cron unbound leftover frame stored directly (must remain filtered on cursor replay)
    const leftoverSeq = ring.nextSeq(sessionKey)
    ring.store(
      sessionKey,
      leftoverSeq,
      Date.now(),
      JSON.stringify({
        type: 'outbound.message',
        sessionKey,
        channel: 'webchat',
        peer: { id: peerId, kind: 'dm' },
        blocks: [{ kind: 'text', text: 'unbound-leftover' }],
        isFinal: false,
        frameSeq: leftoverSeq,
      }),
    )

    // 1) Reconnect with active-turn replay candidate -> NO cron frame replayed
    const activeConn = makeWs()
    await autoResumeFromHello.call(
      host,
      [
        {
          peerId,
          agentId: 'main',
          lastFrameSeq: 0,
          resumeActiveTurnCandidateMessageIds: ['m-user-active'],
        },
      ],
      activeConn.ws as never,
    )
    const activeFrames = activeConn.sent.map((raw) => JSON.parse(raw))
    assert.equal(activeFrames[0].type, 'outbound.active_turn_replay_start')
    const activeMsgs = activeFrames.filter((f) => f.type === 'outbound.message')
    assert.equal(activeMsgs.length, 2, 'active-turn replay must contain only the 2 active-turn frames')
    assert.equal(
      activeMsgs.some((f) => Boolean(f.cronJob)),
      false,
      'active-turn replay must never include cron sideband frames',
    )
    assert.deepEqual(
      activeMsgs.map((f) => f.blocks[0].text),
      ['正在处理工具…', '工具执行完成。'],
    )

    // 2) Reconnect with ordinary cursor replay (lastFrameSeq = preSeq) -> DOES include missed cron push, still excludes non-cron unbound leftover
    const cursorConn = makeWs()
    await autoResumeFromHello.call(
      host,
      [{ peerId, agentId: 'main', lastFrameSeq: preSeq }],
      cursorConn.ws as never,
    )
    const cursorMsgs = cursorConn.sent
      .map((raw) => JSON.parse(raw))
      .filter((f) => f.type === 'outbound.message')
    assert.equal(cursorMsgs.length, 3, 'cursor replay should deliver 2 active-turn frames + 1 missed cron push (not unbound leftover)')
    const replayedCron = cursorMsgs.find((f) => Boolean(f.cronJob))
    assert.ok(replayedCron, 'missed cron push should be replayed on ordinary cursor resume')
    assert.equal(replayedCron.clientMessageId, undefined)
    assert.equal(replayedCron.blocks[0].messageId, 'cron:cron.mid-1')
    assert.equal(
      cursorMsgs.some((f) => f.blocks?.[0]?.text === 'unbound-leftover'),
      false,
      'non-cron unbound leftover frames must still be filtered on replay',
    )
  })
})
