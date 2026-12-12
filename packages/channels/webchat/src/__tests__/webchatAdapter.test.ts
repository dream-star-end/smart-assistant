import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { OutboundRingBuffer, Router } from '@openclaude/gateway'
import {
  InboundMessage,
  OutboundActiveTurnReplayStart,
  OutboundMessage,
  parseSessionKey,
} from '@openclaude/protocol'
import { Value } from '@sinclair/typebox/value'
import { WEBCHAT_CHANNEL_NAME } from '../index.js'

// The channel package exports a name only. Webchat routing and replay are
// implemented by the gateway, not a ChannelAdapter instance.
const router = new Router({
  agents: [{ id: 'main' }, { id: 'support' }],
  default: 'main',
  routes: [{ match: { channel: 'webchat', peerKind: 'dm' }, agent: 'support' }],
})

function inbound(id: string, kind: 'dm' | 'group' = 'dm'): InboundMessage {
  return {
    type: 'inbound.message',
    channel: WEBCHAT_CHANNEL_NAME,
    peer: { id, kind },
    idempotencyKey: 'send-1',
    clientMessageId: 'row-1',
    content: { text: '你好' },
    ts: 100,
  }
}

function store(ring: OutboundRingBuffer, msg: InboundMessage, text: string, isFinal = false) {
  const { sessionKey } = router.route(msg)
  const frameSeq = ring.nextSeq(sessionKey)
  const frame = {
    type: 'outbound.message',
    channel: msg.channel,
    peer: msg.peer,
    sessionKey,
    blocks: [{ kind: 'text', text }],
    isFinal,
    clientMessageId: msg.clientMessageId,
    frameSeq,
  }
  assert.ok(Value.Check(OutboundMessage, frame))
  ring.store(sessionKey, frameSeq, 100, JSON.stringify(frame))
  return frame
}

describe('WEBCHAT_CHANNEL_NAME — gateway wire and session contract', () => {
  it('routes direct messages by channel and isolates the default group with the same peer id', () => {
    const message = inbound('peer_123')
    assert.ok(Value.Check(InboundMessage, message))
    const direct = router.route(message)
    assert.equal(direct.agent.id, 'support')
    assert.equal(direct.sessionKey, 'agent:support:webchat:dm:peer_123')
    assert.deepEqual(parseSessionKey(direct.sessionKey), {
      agentId: 'support',
      channel: WEBCHAT_CHANNEL_NAME,
      peerId: 'peer_123',
      scope: 'dm',
    })
    assert.equal(
      router.route(inbound('peer_123', 'group')).sessionKey,
      'agent:main:webchat:group:peer_123',
    )
  })

  it('replays only missing text and final frames for the reconnecting peer', () => {
    const ring = new OutboundRingBuffer()
    const a = inbound('peer_123')
    const b = inbound('peer_456')
    const first = store(ring, a, 'already seen')
    store(ring, b, 'other session')
    const delta = store(ring, a, '你好')
    store(ring, b, 'private', true)
    const final = store(ring, a, '', true)
    const replay = ring.peekReplay(first.sessionKey, first.frameSeq, 101)
    assert.ok(replay.ok)
    assert.deepEqual(
      replay.sent.map((frame) => JSON.parse(frame.data)),
      [delta, final],
    )
    assert.equal(replay.to, final.frameSeq)
    assert.deepEqual(ring.peekReplay(first.sessionKey, replay.to, 101).sent, [])
  })

  it('refuses cold, stale and future cursors rather than returning partial content', () => {
    const ring = new OutboundRingBuffer({ maxEntries: 1, maxBytes: 8192, maxAgeMs: 100 })
    const msg = inbound('peer_123')
    const { sessionKey } = store(ring, msg, 'one')
    store(ring, msg, 'two')
    store(ring, msg, 'three', true)
    for (const [cursor, reason] of [
      [0, 'no_buffer'],
      [1, 'buffer_miss'],
      [4, 'sequence_mismatch'],
    ] as const) {
      const result = ring.peekReplay(sessionKey, cursor, 101)
      assert.ok(!result.ok)
      assert.equal(result.reason, reason)
      assert.deepEqual(result.sent, [])
    }
  })

  it('rejects invalid inbound peers and replay markers with a wrong channel or turn identity', () => {
    const msg = inbound('peer_123')
    assert.equal(
      Value.Check(InboundMessage, { ...msg, peer: { id: 'peer_123', kind: 'room' } }),
      false,
    )
    const marker = {
      type: 'outbound.active_turn_replay_start',
      sessionKey: router.route(msg).sessionKey,
      channel: msg.channel,
      peer: msg.peer,
      clientMessageId: msg.clientMessageId,
    }
    assert.ok(Value.Check(OutboundActiveTurnReplayStart, marker))
    assert.equal(
      Value.Check(OutboundActiveTurnReplayStart, { ...marker, channel: 'telegram' }),
      false,
    )
    assert.equal(
      Value.Check(OutboundActiveTurnReplayStart, { ...marker, clientMessageId: '' }),
      false,
    )
  })
})
