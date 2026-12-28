import assert from 'node:assert/strict'
import test from 'node:test'
import { stripBinaryPrivateFields } from '../ws/bridge/inboundControls.js'
import { ChatPeer } from '../ws/bridge/pairedTurn.js'
import { personalChatContext } from '../ws/bridge/personalChatContext.js'

const frame = { channel: 'webchat', peer: { kind: 'dm' }, idempotencyKey: 'web:m:0' }
const im = `im${'f'.repeat(28)}`

test('source is carried on the in-process transport, not inferred from message, title or peer', () => {
  const dm = new ChatPeer(() => {}, { platform: 'wecom', group: false })
  const read = (uid: string) => (uid === '7' ? ({ wecom: 'online', qq: 'failed' } as const) : {})
  assert.deepEqual(personalChatContext(7n, dm, frame, im, read), {
    group: false,
    platform: 'wecom',
    states: { wecom: 'online', qq: 'failed' },
  })
  assert.deepEqual(personalChatContext(8n, {}, frame, 'web-peer', read), {
    group: false,
    states: {},
  })
  assert.equal(
    personalChatContext(7n, {}, frame, 'web-peer', () => ({ qq: 'online', token: 'bad' })),
    undefined,
  )
})

test('groups and potentially shared IM sessions never even read the private roster', () => {
  const group = new ChatPeer(() => {}, { platform: 'feishu', group: true })
  const noRead = () => assert.fail('group lookup')
  assert.deepEqual(personalChatContext(7n, group, frame, im, noRead), {
    group: true,
    platform: 'feishu',
  })
  assert.equal(personalChatContext(7n, {}, frame, im, noRead), undefined)
  assert.equal(personalChatContext(7n, new ChatPeer(() => {}), frame, im, noRead), undefined)
  assert.equal(
    personalChatContext(7n, {}, { ...frame, peer: { kind: 'group' } }, 'web', noRead),
    undefined,
  )
})

test('binary JSON passthrough drops client-authored personal chat claims before forwarding', () => {
  const message = { type: 'inbound.message', ...frame, content: { text: 'hello' } }
  const bytes = Buffer.from(
    JSON.stringify({
      ...message,
      _chatAppsContext: { group: false, states: { wechat: 'online' } },
    }),
  )
  const { data, len } = stripBinaryPrivateFields(bytes, bytes.length)
  assert.deepEqual(JSON.parse(data.toString()), message)
  assert.equal(len, Buffer.byteLength(JSON.stringify(message)))
})
