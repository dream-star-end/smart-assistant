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

test('cold boot requires renewal, single reader, animated frame tolerance, and 30s disconnect grace period', () => {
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
    // Identity change no longer invalidates seq 3 within the 5000ms window.
    now += 400
    assert.deepEqual(lab.request({ ...tap, seq: 3 }), { pending: true })
    child.stdout.write('ACK\n' + line(5, 'd') + '\n')
    // Past 5000ms window, frame expires as FRAME_CHANGED.
    now += 5100
    assert.throws(() => lab.request({ ...tap, seq: 5 }), { code: 'FRAME_CHANGED' })
    // Disconnecting watch detaches without killing the VM during the 30s grace window.
    peer.emit('close')
    assert.equal(child.stdin.writableEnded, false)
    assert.equal(lab.hasActiveJob(), true)
    assert.deepEqual(lab.request({ id, op: 'renew', seq: 5 }), { stage: 'ready' })
    // Keep frames alive while detached; after 30s without watch reconnect, sweep stops with video-disconnected.
    for (let i = 6; i <= 10; i++) {
      now += 6000
      child.stdout.write(line(i, 'e') + '\n')
      lab.sweep()
    }
    assert.equal(child.stdin.writableEnded, true)
    assert.throws(() => lab.request({ id, op: 'renew', seq: 5 }), { code: 'LAB_ENDED' })
    const diag = lab.request({ id, op: 'diagnostics' }) as { stopReason?: string; active: boolean }
    assert.equal(diag.active, false)
    assert.equal(diag.stopReason, 'video-disconnected')
  } finally { child.emit('close') }
})

test('watch reconnect within 30s requests keyframe, gates delta frames, restarts streamSeq at 1, and maps gesture workerSeq', () => {
  let now = 30000
  const stdinChunks: string[] = []
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
  })
  child.stdin.setEncoding('utf8')
  child.stdin.on('data', (chunk: string) => stdinChunks.push(chunk))
  const lab = new HarmonyLab(() => child as unknown as ChildProcessWithoutNullStreams, () => now)
  const watch = { id, op: 'watch' }
  lab.request({ id, op: 'video' })
  try {
    const peer1 = new Peer()
    lab.subscribe(watch, peer1.response())
    child.stdout.write(line(1) + '\n' + line(2) + '\n')
    lab.request({ id, op: 'enable', seq: 2 })
    // Drop peer1; VM remains alive and worker continues emitting frames 3 and 4.
    peer1.emit('close')
    assert.equal(lab.hasActiveJob(), true)
    now += 2000
    child.stdout.write(line(3) + '\n' + line(4) + '\n')
    // Reconnect peer2 within 30s.
    now += 2000
    const peer2 = new Peer()
    lab.subscribe(watch, peer2.response())
    // Initial status packet on peer2 must have length=0, seq=0, stage=ready, enabled=true.
    assert.equal(peer2.writes.length, 1)
    assert.equal(peer2.writes[0]!.readUInt32BE(0), 0)
    assert.equal(peer2.writes[0]!.readUInt32BE(4), 0)
    assert.equal(peer2.writes[0]![16] & 2, 2)
    // Worker stdin must have received keyframe request.
    assert.ok(stdinChunks.join('').includes('{"op":"keyframe"}\n'))
    // Pre-keyframe delta frame 5 must be gated (not sent to peer2).
    child.stdout.write(line(5, 'd', delta) + '\n')
    assert.equal(peer2.writes.length, 1)
    // Keyframe 6 opens peer2 stream at streamSeq=1 with key flag set.
    child.stdout.write(line(6, 'e', key) + '\n')
    assert.equal(peer2.writes.length, 2)
    assert.equal(peer2.writes[1]!.readUInt32BE(0), key.length)
    assert.equal(peer2.writes[1]!.readUInt32BE(4), 1)
    assert.equal(peer2.writes[1]![16] & 1, 1)
    // Subsequent delta frame 7 is emitted at streamSeq=2.
    child.stdout.write(line(7, 'f', delta) + '\n')
    assert.equal(peer2.writes.length, 3)
    assert.equal(peer2.writes[2]!.readUInt32BE(4), 2)
    assert.equal(peer2.writes[2]![16] & 1, 0)
    // Gesture sent with client streamSeq=2 must be forwarded to worker with workerSeq=7!
    stdinChunks.length = 0
    assert.deepEqual(lab.request({ id, op: 'tap', seq: 2, points: [360, 989] }), { pending: true })
    assert.equal(stdinChunks.join(''), '{"op":"tap","seq":7,"points":[360,989]}\n')
    // Renew using new streamSeq=2 succeeds even though worker seq is 7.
    assert.deepEqual(lab.request({ id, op: 'renew', seq: 2 }), { stage: 'ready' })
    // Backpressure on peer2 (>3500ms) detaches feed rather than killing the VM immediately.
    peer2.blocked = true
    now += 4600
    lab.sweep() // triggers heartbeat write -> sets blockedAt
    now += 3600
    lab.sweep() // triggers backpressure detach
    assert.equal(lab.hasActiveJob(), true)
    const peer3 = new Peer()
    lab.subscribe(watch, peer3.response())
    assert.equal(peer3.writes.length, 1)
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
  assert.equal(linked.tick(status), true)
  now += 1700
  assert.equal(linked.tick(status), false)
})
