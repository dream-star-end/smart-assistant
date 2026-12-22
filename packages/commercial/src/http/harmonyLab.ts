import type { ServerResponse } from 'node:http'
import { VideoFeed, videoPacket, videoWorker } from './harmonyStream.js'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { HttpError } from './util.js'

// Installed by the node operator, never resolved from a project, request, or user PATH.
const worker = '/usr/local/libexec/clarvy-harmony-lab'
export function provisioned(path = worker) {
  const s = lstatSync(path, { throwIfNoEntry: false })
  return !!s?.isFile() && s.uid === 0 && !(s.mode & 0o022) && !!(s.mode & 0o111)
}
export function launchHarmonyDemo(video = false, digest?: string, project = false) {
  if (project || digest !== undefined) throw bad()
  if (!provisioned() || (video && !provisioned(videoWorker))) throw error(503, 'LAB_UNAVAILABLE')
  return spawn(video ? videoWorker : worker, [], { cwd: '/', env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, shell: false })
}

const stages = ['allocating', 'image', 'boot', 'install', 'launch', 'ready'] as const
type Stage = typeof stages[number]
export type LabScreen = {
  width: number; height: number; videoWidth: number; videoHeight: number; ttl?: number
}
export const harmonyScreen: LabScreen = { width: 720, height: 1560, videoWidth: 540, videoHeight: 1170 }
export type LabStopReason =
  | 'client-stop'
  | 'idle-timeout'
  | 'session-expired'
  | 'frame-stale'
  | 'video-backpressure'
  | 'video-disconnected'
  | 'protocol-error'
  | 'buffer-overflow'
  | 'child-error'
  | 'child-exit'

export type LabLifecycleEvent = {
  event: 'start' | 'stop' | 'close'
  stage: Stage
  seq: number
  project: boolean
  video: boolean
  reason?: LabStopReason
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  durationMs: number
}

type Job = {
  id: string; digest?: string; project: boolean; child: ChildProcessWithoutNullStreams; stage: Stage; expires: number
  startedAt: number; seen: number; frameAt: number; seq: number; png?: string; enabled: boolean
  feed?: VideoFeed; identity?: string; stopReason?: LabStopReason
  recent: Map<number, number>; pending: boolean; lastCommand: number; stopping: boolean
}
const error = (status: number, code: string) => new HttpError(status, code, '模拟器请求未完成')
const bad = () => error(400, 'INVALID_LAB_REQUEST')
const validSeq = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0
const ttl = 15 * 60_000
const maxAge = 7_000
const idleTimeoutMs = 120_000
const bootIdleTimeoutMs = 180_000
const pngStaleKillMs = 45_000
const videoStaleKillMs = 10_000

/** One owner, one private view. The node also takes an exclusive lock across process restarts. */
export class HarmonyLab {
  private job?: Job
  constructor(
    private readonly start: (video: boolean, digest?: string, project?: boolean) => ChildProcessWithoutNullStreams = launchHarmonyDemo,
    private readonly now = Date.now,
    private readonly screen: LabScreen = harmonyScreen,
    private readonly onEvent?: (event: LabLifecycleEvent) => void,
  ) {}

  hasActiveJob() {
    return !!this.job && !this.job.stopping
  }

  private emit(job: Job, event: LabLifecycleEvent['event'], extra: Partial<LabLifecycleEvent> = {}) {
    this.onEvent?.({
      event,
      stage: job.stage,
      seq: job.seq,
      project: job.project,
      video: !!job.feed,
      reason: job.stopReason,
      durationMs: Math.max(0, this.now() - job.startedAt),
      ...extra,
    })
  }

  private stop(job: Job, reason: LabStopReason) {
    if (this.job !== job || job.stopping) return
    job.stopping = true
    job.stopReason = reason
    this.emit(job, 'stop', { reason })
    job.feed?.close()
    job.png = undefined
    job.enabled = false
    job.child.stdin.end('{"op":"stop"}\n')
    const kill = setTimeout(() => {
      if (this.job === job) job.child.kill('SIGKILL')
    }, 14000)
    kill.unref()
    job.child.once('close', () => clearTimeout(kill))
  }

  sweep() {
    const j = this.job
    if (!j) return
    const now = this.now()
    if (j.stopping) return
    const seenLimit = j.seq ? idleTimeoutMs : bootIdleTimeoutMs
    if (now >= j.expires) this.stop(j, 'session-expired')
    else if (now - j.seen >= seenLimit) this.stop(j, 'idle-timeout')
    else if (j.seq && now - j.frameAt > (j.feed ? videoStaleKillMs : pngStaleKillMs)) this.stop(j, 'frame-stale')
    else if (j.feed && !j.feed.tick(j)) this.stop(j, 'video-backpressure')
    else if (j.seq && now - j.frameAt > maxAge) { j.enabled = false; j.png = undefined }
  }

  private read(job: Job, line: string) {
    if (job.stopping || job !== this.job) return
    const now = this.now()
    if (now >= job.expires) return this.stop(job, 'session-expired')
    if (now - job.seen >= (job.seq ? idleTimeoutMs : bootIdleTimeoutMs)) return this.stop(job, 'idle-timeout')
    const [tag, detail, hash, data, extra] = line.split(' ')
    if (tag === 'STAGE' && hash === undefined && stages.slice(0, 5).some(s => s === detail) && !job.seq) {
      job.stage = detail as Stage
      job.feed?.send(job)
      return
    }
    if (line === 'ACK' || line === 'STALE') {
      if (!job.pending) return this.stop(job, 'protocol-error')
      job.pending = false
      if (line === 'STALE') job.enabled = false
      return
    }
    if (job.feed) {
      const packet = videoPacket(line, job.seq + 1, this.screen)
      if (!packet) return this.stop(job, 'protocol-error')
      job.frameAt = this.now()
      if (!job.seq) job.expires = job.frameAt + (this.screen.ttl ?? ttl)
      job.seq++
      job.stage = 'ready'
      if (job.identity !== packet.identity) job.recent.clear()
      if (!job.pending) {
        job.identity = packet.identity
        for (const [n, at] of job.recent) {
          if (job.frameAt - at > 2100 || job.seq - n > 28) job.recent.delete(n)
        }
        job.recent.set(job.seq, job.frameAt)
      }
      if (!job.feed.send(job, packet)) this.stop(job, 'video-backpressure')
      return
    }
    if (tag !== 'PNG' || extra !== undefined || detail !== String(job.seq + 1) || !data || !/^[A-Za-z0-9+/]+=*$/.test(data))
      return this.stop(job, 'protocol-error')
    const raw = Buffer.from(data, 'base64')
    if (raw.length < 57 || raw.length > 2_097_152 ||
      raw.readBigUInt64BE(0) !== 0x89504e470d0a1a0an || raw.readUInt32BE(16) !== this.screen.width ||
      raw.readUInt32BE(20) !== this.screen.height || createHash('sha256').update(raw).digest('hex') !== hash)
      return this.stop(job, 'protocol-error')
    if (job.seq === 0) job.expires = this.now() + (this.screen.ttl ?? ttl)
    job.seq++
    job.frameAt = this.now()
    if (!job.pending) {
      // A newer capture can cross an input in transit. Only unchanged, consecutive
      // bytes qualify. Never bridge a different screen, a gesture or an expiry.
      if (job.png !== data) job.recent.clear()
      for (const [seq, at] of job.recent) {
        if (job.frameAt - at > maxAge || job.seq - seq > 8) job.recent.delete(seq)
      }
      job.recent.set(job.seq, job.frameAt)
      job.png = data
    }
    job.stage = 'ready'
  }

  private open(id: string, video: boolean, digest?: string, project = false) {
    const child = this.start(video, digest, project)
    const startedAt = this.now()
    const job: Job = { id, digest, project, child, feed: video ? new VideoFeed(this.now) : undefined, stage: 'allocating', expires: startedAt + 600_000,
      startedAt, seen: startedAt, recent: new Map(), seq: 0, frameAt: 0, enabled: false, pending: false, lastCommand: 0, stopping: false }
    this.job = job
    this.emit(job, 'start')
    const timer = setInterval(() => this.sweep(), 1000)
    timer.unref()
    let buf = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (job.stopping) return
      buf += chunk
      if (buf.length > 3_100_000) return this.stop(job, 'buffer-overflow')
      let at: number
      while ((at = buf.indexOf('\n')) >= 0) {
        this.read(job, buf.slice(0, at))
        buf = buf.slice(at + 1)
      }
    })
    child.stderr.resume() // Neither transport details nor screenshots go to application logs.
    const abort = () => this.stop(job, 'child-error')
    child.on('error', abort)
    child.stdin.on('error', abort)
    child.stdout.on('error', abort)
    child.once('close', (exitCode, signal) => {
      clearInterval(timer)
      job.png = undefined
      job.stopping = true
      job.feed?.close()
      if (!job.stopReason) job.stopReason = 'child-exit'
      this.emit(job, 'close', { exitCode, signal })
      if (this.job === job) this.job = undefined
    })
    return job
  }

  subscribe(value: Record<string, unknown>, res: ServerResponse) {
    this.sweep()
    if (Object.keys(value).sort().join(',') !== 'id,op' || value.op !== 'watch') throw bad()
    const j = this.job
    if (!j?.feed || j.stopping || j.id !== value.id) throw error(410, 'LAB_ENDED')
    if (!j.feed.attach(res, j, () => this.stop(j, 'video-disconnected'))) throw error(409, 'LAB_BUSY')
  }

  request(value: unknown, approvedDigest?: string, project = false) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad()
    const body = value as Record<string, unknown>
    const { id, op, seq, points } = body
    if (typeof id !== 'string' || !/^[0-9a-f]{48}$/.test(id) || typeof op !== 'string') throw bad()
    const shape = (keys: string) => {
      if (Object.keys(body).sort().join(',') !== keys) throw bad()
    }
    this.sweep()
    if (op === 'start' || op === 'video') {
      shape('id,op')
      if (this.job && (this.job.id !== id || this.job.stopping || this.job.digest !== approvedDigest ||
          this.job.project !== project || !!this.job.feed !== (op === 'video'))) throw error(409, 'LAB_BUSY')
      if (!this.job) this.open(id, op === 'video', approvedDigest, project)
      return { stage: this.job?.stage }
    }
    const j = this.job
    if (!j || id !== j.id || j.stopping) throw error(410, 'LAB_ENDED')
    if (op === 'stop') { shape('id,op'); this.stop(j, 'client-stop'); return { stage: 'ended' } }
    if (op === 'renew' && j.feed) {
      shape('id,op,seq')
      if (!validSeq(seq) || seq > j.seq || j.seq - seq > 36) throw bad()
      j.seen = this.now()
      return { stage: j.stage }
    }
    if (op === 'poll' && !j.feed) {
      shape('id,op,seq')
      if (!validSeq(seq) || seq > j.seq) throw bad()
      j.seen = this.now()
      return { stage: j.stage, enabled: j.enabled, pending: j.pending, fresh: !!j.png,
        seq: j.seq, remaining: Math.max(0, j.expires - this.now()),
        ...(j.png && seq !== j.seq ? { png: j.png } : {}) }
    }
    if (op === 'disable') { shape('id,op'); j.enabled = false; return { enabled: false } }
    const captured = validSeq(seq) ? j.recent.get(seq) : undefined
    if (captured === undefined || this.now() - captured > (j.feed ? 2100 : maxAge) || !(j.png || j.identity) || j.pending)
      throw error(409, 'FRAME_CHANGED')
    if (op === 'enable') { shape('id,op,seq'); j.enabled = true; return { enabled: true } }
    shape('id,op,points,seq')
    const count = op === 'tap' ? 2 : op === 'swipe' ? 4 : op === 'back' ? 0 : -1
    if (!Array.isArray(points) || points.length !== count ||
        !points.every((n, i) => Number.isInteger(n) && n >= 0 && n < (i % 2 ? this.screen.height : this.screen.width))) throw bad()
    if (!j.enabled || this.now() - j.lastCommand < 350) throw error(409, 'LAB_LOCKED')
    j.lastCommand = this.now()
    j.pending = true
    j.identity = undefined
    j.recent.clear()
    j.png = undefined
    j.child.stdin.write(JSON.stringify({ op, seq, points }) + '\n')
    return { pending: true }
  }
}
