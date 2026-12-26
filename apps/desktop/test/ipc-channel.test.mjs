import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'

import { detectHostIpcChannel, announceHostReady } from '../src/host/ipcChannel.mjs'
import { HostToElectron } from '../src/host/ipc.mjs'

test('detectHostIpcChannel prefers parentPort over process.send', () => {
  const port = new EventEmitter()
  const sent = []
  port.postMessage = (msg) => sent.push(msg)
  const proc = {
    parentPort: port,
    send() { sent.push('send') },
    on() {},
  }
  const channel = detectHostIpcChannel(proc)
  assert.equal(channel.kind, 'parentPort')
  announceHostReady(channel)
  assert.equal(sent[0].type, HostToElectron.READY)
})

test('detectHostIpcChannel falls back to process.send for child_process.fork', () => {
  const proc = new EventEmitter()
  const sent = []
  proc.send = (msg) => sent.push(msg)
  const channel = detectHostIpcChannel(proc)
  assert.equal(channel.kind, 'process.send')
  channel.send({ type: 'hello' })
  assert.deepEqual(sent, [{ type: 'hello' }])
  proc.connected = false
  channel.send({ type: HostToElectron.STOPPED, reason: 'ipc_disconnect' })
  assert.deepEqual(sent, [{ type: 'hello' }], 'no send on a disconnected Node IPC channel')
})

test('a late IPC write failure preserves disconnect and only ignores closed-channel errors', async () => {
  for (const code of ['EPIPE', 'ERR_IPC_CHANNEL_CLOSED', 'ECONNRESET', 'EIO', null]) {
    const proc = new EventEmitter()
    proc.connected = true
    const error = code ? Object.assign(new Error(code), { code }) : null
    const errors = []
    let disconnects = 0
    let writes = 0
    proc.on('error', err => errors.push(err))
    proc.send = (message, done) => {
      assert.equal(message.type, HostToElectron.STATE)
      assert.equal(proc.connected, true)
      writes++
      queueMicrotask(() => {
        if (done) done(error)
        else if (error) proc.emit('error', error)
      })
    }
    const channel = detectHostIpcChannel(proc)
    channel.onDisconnect(() => { disconnects++ })
    channel.send({ type: HostToElectron.STATE })
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(errors, code === 'EIO' ? [error] : [])
    assert.equal(disconnects, 0)
    proc.connected = false
    proc.emit('disconnect')
    assert.equal(disconnects, 1)
    channel.send({ type: HostToElectron.STOPPED })
    assert.equal(writes, 1)
  }
})

test('detectHostIpcChannel returns null when no IPC exists', () => {
  assert.equal(detectHostIpcChannel({}), null)
})
