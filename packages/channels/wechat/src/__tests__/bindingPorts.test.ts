import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createHook } from 'node:async_hooks'
import * as channel from '@openclaude/channel-wechat'
import * as transport from '@openclaude/channel-wechat/ilink'
import { createWechatChannel } from '../manager.js'
const { cancelPairing, resumePairing } = channel
import { pollPairing } from '../pairing.js'

test('unrecognized and cancelled scans do not access a binding store', async () => {
  const scan = 'unissued-local-fixture'
  cancelPairing(scan)
  assert.deepEqual(await resumePairing('42', scan), { status: 'expired' })
  assert.deepEqual(await pollPairing('42', scan, async () => {
    assert.fail('unissued scans cannot persist a binding')
  }), { status: 'expired' })
})

test('managed front door preserves the public transport identity without a second global store', () => {
  assert.deepEqual(Object.keys(channel).sort(), [...Object.keys(transport), 'resumePairing', 'wechatChannelFactory'].sort())
  for (const name of Object.keys(transport) as Array<keyof typeof transport>) {
    assert.equal(channel[name], transport[name], name)
  }
  assert.equal(channel.wechatChannelFactory().id, 'wechat')
})

test('shutdown while the initial binding query is pending cannot revive the channel or install a timer', async t => {
  const observed: string[] = []
  let done: () => void = () => assert.fail('binding query was not started')
  const pending = new Promise<void>(resolve => { done = resolve })
  const adapter = createWechatChannel({
    async listActive() { observed.push('read'); await pending; return [] },
    async cursor() { assert.fail('unexpected cursor write') },
    async status() { assert.fail('unexpected status write') },
  })
  t.after(() => adapter.shutdown())
  const start = adapter.init({
    config: {}, dispatch() { assert.fail('unexpected inbound') },
    log: { info: message => observed.push(message), error: message => observed.push(message) },
  })
  assert.deepEqual(observed, ['read'])
  await adapter.shutdown()
  let timers = 0
  const hooks = createHook({ init(_id, type) { if (type === 'Timeout') timers++ } })
  hooks.enable()
  try {
    done()
    await start
  } finally {
    hooks.disable()
  }
  assert.deepEqual(observed, ['read'])
  assert.equal(timers, 0)
})
