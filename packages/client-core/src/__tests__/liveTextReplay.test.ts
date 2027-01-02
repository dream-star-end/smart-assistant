import assert from 'node:assert/strict'
import { describe, it, type TestContext } from 'node:test'
import { assembleLiveUnitsPage } from '@openclaude/protocol/liveUnits'
import type { OutboundContentBlock, OutboundMessageWire } from '../chat/frames'
import { snapshotQuery, type SessionSnapshot } from '../chat/sessionSnapshot'
import { ChatSocketCore } from '../chat/socketCore/chatSocketCore'

const id = 's-live'
const sessionKey = 'agent:main:webchat:dm:s-live'
const owner = 'm-live-1'
const streamKey = 'dispatch:11111111-1111-4111-8111-111111111111:1'
const meta = {
  streamClientMessageIds: [owner], openDispatch: true, hasTapeProjection: false, tapeProjectionVersion: 0,
}

function frame(seq: number, block: OutboundContentBlock) {
  const payload: OutboundMessageWire = {
    type: 'outbound.message', sessionKey, peer: { id, kind: 'dm' }, channel: 'webchat', clientMessageId: owner,
    frameSeq: seq, ts: 1000 + seq, isFinal: false, blocks: [block],
  }
  return { recordId: String(seq), frameSeq: seq, clientMessageId: owner, streamKey, payload }
}

function chunk(seq: number, text: string, messageId = 'srv-s0') {
  return frame(seq, { kind: 'text', text, messageId })
}

type RecordFrame = ReturnType<typeof frame>

function harness(t: TestContext) {
  const socket = new ChatSocketCore({
    getToken: () => '', getAuthEpoch: () => 0, defaultAgentId: 'main',
    silentRefresh: async epoch => ({ kind: 'transient', epoch, retryAfterMs: 500 }),
    onAuthExpired: () => {},
  })
  t.after(() => socket.stop())
  const session = socket.ensureSession(id, 'main')
  socket.beginTurn(session, owner, 'main')
  const hydrate = (records: RecordFrame[], options = {}) => socket.hydrateDurableLiveFrameJournal(
    id, async () => ({ ...meta, frames: [], hasMore: false, nextCursor: null }),
    async () => {}, async () => assembleLiveUnitsPage(records, meta, options),
  )
  const replay = (records: RecordFrame[], key = streamKey) => {
    const last = records.at(-1)!.frameSeq
    const snap: SessionSnapshot = {
      v: 1, sessionId: id, asOf: 2000, streamKey: key, frames: records, lastFrameSeq: last, lastFrameAt: null,
      dispatch: { id: key.split(':')[1]!, agentId: 'main', clientMessageId: owner, status: 'accepted',
        since: 500, acceptedAt: 600, terminalAt: null, attempt: key === streamKey ? 1 : 2, outcome: null },
      pendingPermissions: { completeness: 'complete', items: [] }, engineReady: true,
      turnStatus: null, usage: null, credits: null, hasMore: false, nextAfterSeq: last,
      gap: { reason: 'cursor_reset' }, reconcile: null,
    }
    return socket.applySessionSnapshot(id, snap, { via: 'ws', requestedAt: Date.now() })
  }
  const send = (record: RecordFrame) => socket.dispatch(record.payload)
  const texts = () => session.messages.filter(m => m.role === 'assistant').map(m => m.text)
  return { session, hydrate, replay, send, texts }
}

describe('live unit and cursor-reset replay convergence', () => {
  for (const order of ['units first', 'snapshot first', 'cold units first']) {
    it(`${order}: one progress row around tool calls, then normal deltas`, async t => {
      const { session, hydrate, replay, send, texts } = harness(t)
      const records = [
        frame(1, { kind: 'tool_use', toolName: 'Bash', blockId: 'before' }),
        ...Array.from({ length: 72 }, (_, i) => chunk(i + 2, i % 2 ? '好' : '你')),
        frame(74, { kind: 'tool_use', toolName: 'Agent', blockId: 'after' }),
      ]
      const expected = '你好'.repeat(36)
      if (order !== 'cold units first') {
        records.forEach(send)
        assert.deepEqual(texts(), [expected])
        assert.equal(snapshotQuery(session).streamKey, undefined)
      }
      // Both recoveries queue before either completes, just like HTTP + hello.
      await Promise.all(order === 'snapshot first'
        ? [replay(records), hydrate(records)] : [hydrate(records), replay(records)])
      assert.deepEqual(texts(), [expected])
      assert.equal(session.messages.filter(m => m.blockId === 'after').length, 1)
      send(chunk(75, '你好', 'srv-s1'))
      send(chunk(76, '你好', 'srv-s1'))
      send(chunk(76, '你好', 'srv-s1'))
      assert.deepEqual(texts(), [expected, '你好你好'])
    })
  }

  it('rebuilds sparse segments, including an intervening frame missing from the unit', async t => {
    const { hydrate, replay, send, texts } = harness(t)
    const first = chunk(1, '甲')
    const last = chunk(3, '丙')
    await hydrate([first, last])
    await replay([first, chunk(2, '乙'), last])
    send(chunk(4, '丁'))
    assert.deepEqual(texts(), ['甲乙丙丁'])
  })

  it('does not treat a truncated preview as complete coverage', async t => {
    const { hydrate, replay, texts } = harness(t)
    const full = '正文'.repeat(2000)
    const records = [chunk(1, full)]
    await hydrate(records, { maxBytes: 5100, previewMax: 40 })
    assert.deepEqual(texts(), [full.slice(0, 40)])
    await replay(records)
    assert.equal(texts()[0]?.length, full.length)
    assert.deepEqual(texts(), [full])
  })

  it('isolates a new stream reusing the same owner, message id and sequence', async t => {
    const { hydrate, replay, send, texts } = harness(t)
    await hydrate([chunk(1, '旧')])
    await replay([chunk(1, '新')], streamKey.replace(/:1$/, ':2'))
    send(chunk(2, '流'))
    assert.deepEqual(texts(), ['新流'])
  })

  it('does not roll back a newer same-stream snapshot when a shorter unit arrives late', async t => {
    const { hydrate, replay, send, texts } = harness(t)
    await replay([chunk(1, '前'), chunk(2, '后')])
    await hydrate([chunk(1, '前')])
    send(chunk(3, '续'))
    assert.deepEqual(texts(), ['前后续'])
  })

  it('keeps the hydrated prefix for a tail-only update and for a stale reset', async t => {
    const { hydrate, replay, send, texts, session } = harness(t)
    session._frameSeqContainerId = 1
    await hydrate([chunk(1, '甲'), chunk(2, '乙')])
    send(chunk(3, '丙'))
    await replay([chunk(1, '甲'), chunk(2, '乙')])
    send(chunk(4, '丁'))
    assert.deepEqual(texts(), ['甲乙丙丁'])
  })

  it('can keep streaming after a thinking row is rebuilt, without writing to a detached pointer', async t => {
    const { hydrate, replay, send, session } = harness(t)
    const thought = (seq: number) => frame(seq, { kind: 'thinking', messageId: 'srv-thinking', text: '想' })
    await hydrate([thought(1)])
    await replay([thought(1)])
    send(thought(2))
    const rows = session.messages.filter(m => m.role === 'thinking')
    assert.deepEqual(rows.map(m => m.text), ['想想'])
    assert.equal(session._streamingThinking, rows[0])
  })

  it('stamps frame.ts onto replayed text, thinking, and cron rows instead of wall-clock Date.now()', async t => {
    const { send, session } = harness(t)
    const historicalTextTs = Date.now() - 8 * 60_000
    const historicalThinkingTs = historicalTextTs - 15_000
    const historicalCronTs = historicalTextTs - 30_000

    send({
      ...frame(1, { kind: 'thinking', messageId: 'srv-hist-thinking', text: '历史思考' }),
      payload: {
        ...frame(1, { kind: 'thinking', messageId: 'srv-hist-thinking', text: '历史思考' }).payload,
        ts: historicalThinkingTs,
      },
    })
    send({
      ...frame(2, { kind: 'text', messageId: 'srv-hist-text', text: '历史正文片段' }),
      payload: {
        ...frame(2, { kind: 'text', messageId: 'srv-hist-text', text: '历史正文片段' }).payload,
        ts: historicalTextTs,
      },
    })
    send({
      ...frame(3, { kind: 'text', messageId: 'srv-hist-cron', text: '定时推送' }),
      payload: {
        ...frame(3, { kind: 'text', messageId: 'srv-hist-cron', text: '定时推送' }).payload,
        ts: historicalCronTs,
        cronJob: { id: 'cron-1', label: '巡检' },
      },
    })
    const beforeFallback = Date.now()
    send({
      ...frame(4, { kind: 'text', messageId: 'srv-invalid-ts', text: '缺省时间戳' }),
      payload: {
        ...frame(4, { kind: 'text', messageId: 'srv-invalid-ts', text: '缺省时间戳' }).payload,
        ts: 0,
      },
    })
    const afterFallback = Date.now()

    assert.equal(session.messages.find(m => m.id === 'srv-hist-thinking')?.ts, historicalThinkingTs)
    assert.equal(session.messages.find(m => m.id === 'srv-hist-text')?.ts, historicalTextTs)
    const cronRow = session.messages.find(m => m.id === 'srv-hist-cron')
    assert.equal(cronRow?.ts, historicalCronTs)
    assert.equal(cronRow?.completedAt, historicalCronTs)
    const fallbackTs = session.messages.find(m => m.id === 'srv-invalid-ts')?.ts ?? 0
    assert.ok(fallbackTs >= beforeFallback && fallbackTs <= afterFallback)
  })
})
