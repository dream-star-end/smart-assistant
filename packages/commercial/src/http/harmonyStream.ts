import type { ServerResponse } from 'node:http'

export const videoWorker = '/usr/local/libexec/clarvy-harmony-video'
const maxPacket = 524288
const phases = ['allocating', 'image', 'boot', 'install', 'launch', 'ready']

type View = { stage: string; enabled: boolean; pending: boolean; seq: number; expires: number }
export type VideoPacket = { bytes: Buffer; key: boolean; identity: string }

/** The peer is a fixed operator process. Do not forward arbitrary worker stdout. */
export function videoPacket(line: string, next: number,
  screen = { videoWidth: 540, videoHeight: 1170 }): VideoPacket | undefined {
  const [tag, serial, kind, identity, data, extra] = line.split(' ')
  if (!kind || !identity || tag !== 'VP8' || extra !== undefined || serial !== String(next) ||
      !['K', 'D'].includes(kind) || !/^[0-9a-f]{64}$/.test(identity) ||
      !data || data.length > 700000 || data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) return
  const bytes = Buffer.from(data, 'base64')
  const key = kind === 'K'
  if (bytes.toString('base64') !== data || bytes.length < 3 || bytes.length > maxPacket || (bytes[0]! & 1) !== (key ? 0 : 1)) return
  if (key) {
    if (bytes.length < 10 || bytes.readUIntBE(3, 3) !== 0x9d012a ||
        bytes.readUInt16LE(6) !== screen.videoWidth || bytes.readUInt16LE(8) !== screen.videoHeight) return
  } else if (next === 1) return
  return { bytes, key, identity }
}

/** Length-prefixed VP8 on authenticated streaming POST. Single reader, no replay.
 * 20-byte network order header: length, sequence, relative ms, remaining ms,
 * flags (key, input, pending), phase, protocol marker. Empty payload = status.
 */
export class VideoFeed {
  private res?: ServerResponse
  private blockedAt = 0
  private lastSend = 0
  private readonly started: number
  constructor(private readonly now: () => number) { this.started = now() }

  attach(res: ServerResponse, state: View, closed: () => void) {
    if (this.res || res.destroyed || res.writableEnded) return false
    this.res = res
    res.statusCode = 200
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Accel-Buffering', 'no')
    res.setHeader('Cache-Control', 'no-store, private, no-transform')
    res.once('close', closed)
    res.once('error', closed)
    res.on('drain', () => { this.blockedAt = 0 })
    res.flushHeaders()
    this.send(state)
    return true
  }

  send(state: View, packet?: VideoPacket) {
    const res = this.res
    if (!res || res.destroyed || res.writableEnded) return false
    if (res.writableLength + 20 + (packet?.bytes.length ?? 0) > maxPacket + 20 || (this.blockedAt && this.now() - this.blockedAt > 1800)) return false
    const phase = phases.indexOf(state.stage)
    if (phase < 0) return false
    const now = this.now()
    this.lastSend = now
    const buf = Buffer.allocUnsafe(20 + (packet?.bytes.length ?? 0))
    buf.writeUInt32BE(buf.length - 20, 0)
    buf.writeUInt32BE(state.seq, 4)
    buf.writeUInt32BE(Math.max(0, now - this.started) >>> 0, 8)
    buf.writeUInt32BE(Math.max(0, state.expires - now) >>> 0, 12)
    buf[16] = (packet?.key ? 1 : 0) | (state.enabled ? 2 : 0) | (state.pending ? 4 : 0)
    buf[17] = phase
    buf.writeUInt16BE(0x4801, 18)
    packet?.bytes.copy(buf, 20)
    if (!res.write(buf) && !this.blockedAt) this.blockedAt = now
    return true
  }

  tick(state: View) {
    if (!this.res) return this.now() - this.started < 12000
    if (this.blockedAt && this.now() - this.blockedAt > 1800) return false
    return this.now() - this.lastSend < 4500 || this.send(state)
  }

  close() {
    const res = this.res
    this.res = undefined
    if (!res || res.destroyed || res.writableEnded) return
    if (res.writableLength) res.destroy()
    else res.end()
  }
}
