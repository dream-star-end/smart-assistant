import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import type { ServerResponse } from 'node:http'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import { HarmonyLab } from '../harmonyLab.js'
import { VideoFeed, videoPacket } from '../harmonyStream.js'

const key = Buffer.from('1000009d012a1c02920400', 'hex')
const delta = Buffer.from('11000000', 'hex')
const id = 'a'.repeat(48)
const line = (seq: number, char = 'b', body = seq === 1 ? key : delta) =>
  'VP8 ' + seq + ' ' + (body === key ? 'K' : 'D') + ' ' + char.repeat(64) + ' ' + body.toString('base64')

class Peer extends EventEmitter {
  writableLength = 0
  writes: Buffer[] = []
  blocked = false
  setHeader() {}
  flushHeaders() {}
  end() {}
  destroy() {}
  write(buf: Buffer) { this.writes.push(buf); return !this.blocked }
  response() { return this as unknown as ServerResponse }
}

test('VP8 stream starts on a bounded keyframe; accepts subsequent keyframes and rejects corrupt envelopes', () => {
  assert.deepEqual(videoPacket(line(1), 1)?.bytes, key)
  assert.equal(videoPacket(line(2), 2)?.key, false)
  assert.equal(videoPacket(line(13, 'c', key), 13)?.key, true)
  for (const invalid of [line(1, 'x'), line(1) + ' extra', line(1, 'c', delta), line(3),
    line(1).replace(' K ', ' D '), 'VP8', line(1, 'c', Buffer.alloc(524289)),
    line(1).replace(key.toString('base64'), Buffer.alloc(13).toString('base64'))]) {
    assert.equal(videoPacket(invalid, 1), undefined)
  }
})

test('cold boot requires an authenticated renewal, single reader, old-frame fencing and abort on disconnect', () => {
  let now = 20000
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  })
  const lab = new HarmonyLab(() => child as unknown as ChildProcessWithoutNullStreams, () => now)
  const peer = new Peer()
  const watch = { id, op: 'watch' }
  lab.request({ id, op: 'video' })
  try {
    assert.throws(() => lab.subscribe({ ...watch, id: 'c'.repeat(48) }, peer.response()))
    lab.subscribe(watch, peer.response())
    assert.throws(() => lab.subscribe(watch, new Peer().response()), { code: 'LAB_BUSY' })
    child.stdout.write('STAGE boot\n')
    for (let i = 0; i < 15; ++i) {
      now += 12000
      lab.request({ id, op: 'renew', seq: 0 })
    }
    assert.throws(() => lab.request({ id, op: 'poll', seq: 0 }))
    child.stdout.write(line(1) + '\n' + line(2) + '\n')
    const first = peer.writes.at(-2)!
    assert.equal(first.readUInt16BE(18), 0x4801)
    assert.equal(first[16], 1)
    assert.equal(first.readUInt32BE(0), key.length)
    assert.deepEqual(first.subarray(20), key)
    const tap = { id, op: 'tap', seq: 1, points: [360, 989] }
    assert.throws(() => lab.request(tap), { code: 'LAB_LOCKED' })
    lab.request({ id, op: 'enable', seq: 1 })
    lab.request(tap)
    assert.throws(() => lab.request(tap))
    child.stdout.write('ACK\n' + line(3) + '\n' + line(4, 'c') + '\n')
    now += 400
    assert.throws(() => lab.request({ ...tap, seq: 3 }), { code: 'FRAME_CHANGED' })
    now += 2200
    assert.throws(() => lab.request({ ...tap, seq: 4 }), { code: 'FRAME_CHANGED' })
    peer.emit('close')
    assert.equal(child.stdin.writableEnded, true)
    assert.throws(() => lab.request({ id, op: 'renew', seq: 4 }), { code: 'LAB_ENDED' })
  } finally { child.emit('close') }
})

test('missing receiver and stalled writes expire promptly', () => {
  let now = 13000
  const status = { stage: 'boot', seq: 0, expires: 180000, enabled: false, pending: false }
  const feed = new VideoFeed(() => now)
  now += 12000
  assert.equal(feed.tick(status), false)
  const peer = new Peer()
  const linked = new VideoFeed(() => now)
  peer.blocked = true
  linked.attach(peer.response(), status, () => {})
  now += 1801
  assert.equal(linked.tick(status), false)
})
