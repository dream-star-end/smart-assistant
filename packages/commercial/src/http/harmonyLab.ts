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

type RecentEntry = { at: number; workerSeq: number }
type ClosedSnapshot = {
  id: string; stopReason?: LabStopReason; stage: Stage; logs: string[]; lastError?: string; closedAt: number
}
type InputPayload =
  | { op: 'tap' | 'swipe' | 'back' | 'longpress'; points: number[] }
  | { op: 'text'; text: string }
  | { op: 'key'; key: 'home' | 'enter' | 'backspace' | 'relaunch' }

type Job = {
  id: string; digest?: string; project: boolean; child: ChildProcessWithoutNullStreams; stage: Stage; expires: number
  startedAt: number; seen: number; frameAt: number; seq: number; png?: string; enabled: boolean
  feed?: VideoFeed; identity?: string; stopReason?: LabStopReason; detachedAt?: number
  recent: Map<number, RecentEntry>; pending: boolean; lastCommand: number; stopping: boolean
  diagLogs: string[]; stderrLogs: string[]; lastError?: string
}
const error = (status: number, code: string) => new HttpError(status, code, '模拟器请求未完成')
const bad = () => error(400, 'INVALID_LAB_REQUEST')
const validSeq = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0
const ttl = 15 * 60_000
const maxAge = 7_000
const videoRecentMaxAge = 5_000
const maxRecentFrames = 60
const minCommandIntervalMs = 120
const detachGraceMs = 30_000
const lastClosedTtlMs = 60_000
const maxDiagLineBytes = 16_384
const maxDiagLogs = 40
const maxStderrLogs = 30
const maxSingleLogChars = 240
const idleTimeoutMs = 120_000
const bootIdleTimeoutMs = 180_000
const pngStaleKillMs = 45_000
const videoStaleKillMs = 10_000
const allowedKeys = new Set(['home', 'enter', 'backspace', 'relaunch'])
const forbiddenTextControlRe = /[\x00-\x08\x0b-\x1f\x7f]/
const ansiEscapeRe = /\x1b\[[0-9;?]*[ -/]*[@-~]/g
const secretOrBlobRe = /(?:data:image\/|iVBORw0KGgo|-----BEGIN\s|[A-Za-z0-9+/]{80,}={0,2}|(?:bearer|token|secret|password|passwd|api[_-]?key|authorization|cookie)\s*[:=]|\bsk-[A-Za-z0-9]{16,}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b)/i

function sanitizeDiagLine(raw: string): string | undefined {
  if (typeof raw !== 'string' || raw.length > 1024) return
  const cleaned = raw.replace(ansiEscapeRe, '').replace(/\r/g, '').replace(/[\t\n]+/g, ' ').trim()
  if (!cleaned || forbiddenTextControlRe.test(cleaned) || secretOrBlobRe.test(cleaned)) return
  return cleaned.length > maxSingleLogChars ? cleaned.slice(0, maxSingleLogChars) : cleaned
}

function applyDiagLine(job: Job, line: string): boolean {
  if (!line.startsWith('DIAG ')) return false
  const payload = line.slice(5)
  if (!payload || payload.length > maxDiagLineBytes || payload.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return true
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return true
    if (Array.isArray(parsed.lines)) {
      for (const item of parsed.lines) {
        if (typeof item !== 'string') continue
        const clean = sanitizeDiagLine(item)
        if (!clean) continue
        job.diagLogs.push(clean)
        if (job.diagLogs.length > maxDiagLogs) job.diagLogs.shift()
      }
    }
    if (typeof parsed.lastError === 'string') {
      const cleanErr = sanitizeDiagLine(parsed.lastError)
      if (cleanErr) job.lastError = cleanErr
    }
  } catch {
    // Ignore malformed diagnostic envelopes without disrupting the live session.
  }
  return true
}

/** One owner, one private view. The node also takes an exclusive lock across process restarts. */
export class HarmonyLab {
  private job?: Job
  private lastClosed?: ClosedSnapshot
  constructor(
    private readonly start: (video: boolean, digest?: string, project?: boolean) => ChildProcessWithoutNullStreams = launchHarmonyDemo,
    private readonly now = Date.now,
    private readonly screen: LabScreen = harmonyScreen,
    private readonly onEvent?: (event: LabLifecycleEvent) => void,
  ) {}

  hasActiveJob() {
    return !!this.job && !this.job.stopping
  }

  activeJobId() {
    return this.job?.id
  }

  async stopActiveAndWait(timeoutMs = 4500): Promise<void> {
    const target = this.job
    if (!target) return
    if (!target.stopping) this.stop(target, 'client-stop')
    await new Promise<void>((resolve) => {
      if (this.job !== target) return resolve()
      let done = false
      let forceTimer: ReturnType<typeof setTimeout> | undefined
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(graceTimer)
        if (forceTimer) clearTimeout(forceTimer)
        target.child.off('close', finish)
        resolve()
      }
      const graceTimer = setTimeout(() => {
        if (this.job === target) {
          try {
            target.child.kill('SIGKILL')
          } catch {
            // Process may have already exited before forced termination.
          }
          forceTimer = setTimeout(() => {
            if (this.job === target) {
              this.recordClosed(target)
              this.job = undefined
            }
            finish()
          }, 300)
          forceTimer.unref()
        } else {
          finish()
        }
      }, Math.max(50, timeoutMs))
      graceTimer.unref()
      target.child.once('close', finish)
    })
  }

  private collectLogs(job: Job) {
    return [...job.diagLogs, ...job.stderrLogs]
  }

  private resolveLastError(job: Job) {
    return job.lastError ?? (job.stopReason && job.stopReason !== 'client-stop' ? job.stderrLogs.at(-1) : undefined)
  }

  private recordClosed(job: Job) {
    this.lastClosed = {
      id: job.id,
      stopReason: job.stopReason,
      stage: job.stage,
      logs: this.collectLogs(job),
      lastError: this.resolveLastError(job),
      closedAt: this.now(),
    }
  }

  private endedError(id?: string) {
    const reason = (this.job && this.job.id === id ? this.job.stopReason : undefined)
      ?? (this.lastClosed && this.lastClosed.id === id && this.now() - this.lastClosed.closedAt <= lastClosedTtlMs
        ? this.lastClosed.stopReason : undefined)
    const message = reason === 'child-exit' || reason === 'child-error' ? '模拟器进程已意外退出'
      : reason === 'idle-timeout' || reason === 'session-expired' ? '模拟器会话已超时释放'
      : reason === 'video-disconnected' || reason === 'video-backpressure' ? '模拟器视频流连接已断开'
      : reason === 'frame-stale' ? '模拟器画面长时间未响应'
      : reason === 'client-stop' ? '模拟器已停止'
      : '模拟器请求未完成'
    return new HttpError(410, 'LAB_ENDED', message)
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

  private detachFeed(job: Job) {
    if (this.job !== job || job.stopping) return
    job.feed?.detach()
    if (job.detachedAt === undefined) job.detachedAt = this.now()
  }

  private stop(job: Job, reason: LabStopReason) {
    if (this.job !== job || job.stopping) return
    job.stopping = true
    job.stopReason = reason
    this.recordClosed(job)
    this.emit(job, 'stop', { reason })
    job.feed?.close()
    job.png = undefined
    job.enabled = false
    if (!job.child.stdin.writableEnded) job.child.stdin.end('{"op":"stop"}\n')
    const kill = setTimeout(() => {
      if (this.job === job) job.child.kill('SIGKILL')
    }, 14000)
    kill.unref()
    job.child.once('close', () => clearTimeout(kill))
  }

  sweep() {
    const now = this.now()
    if (this.lastClosed && now - this.lastClosed.closedAt > lastClosedTtlMs) this.lastClosed = undefined
    const j = this.job
    if (!j || j.stopping) return
    const seenLimit = j.seq ? idleTimeoutMs : bootIdleTimeoutMs
    if (now >= j.expires) this.stop(j, 'session-expired')
    else if (now - j.seen >= seenLimit) this.stop(j, 'idle-timeout')
    else if (j.detachedAt !== undefined && now - j.detachedAt >= detachGraceMs) this.stop(j, 'video-disconnected')
    else if (j.seq && now - j.frameAt > (j.feed ? videoStaleKillMs : pngStaleKillMs)) this.stop(j, 'frame-stale')
    else if (j.feed && !j.feed.tick(j)) {
      if (j.feed.isAttached()) this.detachFeed(j)
      else this.stop(j, 'video-backpressure')
    }
    else if (j.seq && now - j.frameAt > maxAge) { j.enabled = false; j.png = undefined }
  }

  private recordRecent(job: Job, clientSeq: number, workerSeq: number, windowMs: number) {
    for (const [n, entry] of job.recent) {
      if (job.frameAt - entry.at > windowMs) job.recent.delete(n)
    }
    job.recent.set(clientSeq, { at: job.frameAt, workerSeq })
    while (job.recent.size > maxRecentFrames) {
      const oldest = job.recent.keys().next().value
      if (oldest === undefined) break
      job.recent.delete(oldest)
    }
  }

  private read(job: Job, line: string) {
    if (job.stopping || job !== this.job) return
    const now = this.now()
    if (now >= job.expires) return this.stop(job, 'session-expired')
    if (now - job.seen >= (job.seq ? idleTimeoutMs : bootIdleTimeoutMs)) return this.stop(job, 'idle-timeout')
    if (applyDiagLine(job, line)) return
    const [tag, detail, hash, data, extra] = line.split(' ')
    if (tag === 'STAGE' && hash === undefined && stages.slice(0, 5).some(s => s === detail) && !job.seq) {
      job.stage = detail as Stage
      if (job.feed?.isAttached() && !job.feed.send(job)) this.detachFeed(job)
      return
    }
    if (line === 'ACK' || line === 'STALE') {
      if (!job.pending) return this.stop(job, 'protocol-error')
      job.pending = false
      return
    }
    if (job.feed) {
      const packet = videoPacket(line, job.seq + 1, this.screen)
      if (!packet) return this.stop(job, 'protocol-error')
      job.frameAt = this.now()
      if (!job.seq) job.expires = job.frameAt + (this.screen.ttl ?? ttl)
      job.seq++
      job.stage = 'ready'
      if (!job.pending) job.identity = packet.identity
      if (job.feed.isAttached()) {
        const beforeSeq = job.feed.streamSeq
        if (!job.feed.send(job, packet)) {
          this.detachFeed(job)
          return
        }
        const emittedSeq = job.feed.streamSeq
        if (!job.pending && emittedSeq !== beforeSeq) {
          this.recordRecent(job, emittedSeq, job.seq, videoRecentMaxAge)
        }
      }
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
      this.recordRecent(job, job.seq, job.seq, maxAge)
      job.png = data
    }
    job.stage = 'ready'
  }

  private open(id: string, video: boolean, digest?: string, project = false) {
    const child = this.start(video, digest, project)
    const startedAt = this.now()
    const job: Job = { id, digest, project, child, feed: video ? new VideoFeed(this.now) : undefined, stage: 'allocating', expires: startedAt + 600_000,
      startedAt, seen: startedAt, recent: new Map(), seq: 0, frameAt: 0, enabled: false, pending: false, lastCommand: 0, stopping: false,
      diagLogs: [], stderrLogs: [] }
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
    let errBuf = ''
    const pushStderrLine = (raw: string) => {
      const clean = sanitizeDiagLine(raw)
      if (!clean) return
      job.stderrLogs.push(clean)
      if (job.stderrLogs.length > maxStderrLogs) job.stderrLogs.shift()
    }
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      if (errBuf.length + chunk.length > 16_384) {
        const combined = (errBuf + chunk).slice(-8192)
        const nl = combined.indexOf('\n')
        errBuf = nl >= 0 ? combined.slice(nl + 1) : ''
        return
      }
      errBuf += chunk
      let at: number
      while ((at = errBuf.indexOf('\n')) >= 0) {
        pushStderrLine(errBuf.slice(0, at))
        errBuf = errBuf.slice(at + 1)
      }
    })
    child.stderr.on('end', () => {
      if (errBuf) { pushStderrLine(errBuf); errBuf = '' }
    })
    child.stderr.on('error', () => undefined)
    const abort = () => this.stop(job, 'child-error')
    child.on('error', abort)
    child.stdin.on('error', abort)
    child.stdout.on('error', abort)
    child.once('close', (exitCode, signal) => {
      clearInterval(timer)
      if (errBuf) { pushStderrLine(errBuf); errBuf = '' }
      job.png = undefined
      job.stopping = true
      job.feed?.close()
      if (!job.stopReason) job.stopReason = 'child-exit'
      this.recordClosed(job)
      this.emit(job, 'close', { exitCode, signal })
      if (this.job === job) this.job = undefined
    })
    return job
  }

  subscribe(value: Record<string, unknown>, res: ServerResponse) {
    this.sweep()
    if (Object.keys(value).sort().join(',') !== 'id,op' || value.op !== 'watch') throw bad()
    const j = this.job
    if (!j?.feed || j.stopping || j.id !== value.id) throw this.endedError(typeof value.id === 'string' ? value.id : undefined)
    if (!j.feed.attach(res, j, () => this.detachFeed(j))) throw error(409, 'LAB_BUSY')
    j.detachedAt = undefined
    j.seen = this.now()
    j.recent.clear()
    if (j.seq > 0 && !j.child.stdin.writableEnded) {
      j.child.stdin.write('{"op":"keyframe"}\n')
    }
  }

  private parseInputCommand(op: string, body: Record<string, unknown>, shape: (keys: string) => void): InputPayload {
    if (op === 'text') {
      shape('id,op,seq,text')
      const { text } = body
      if (typeof text !== 'string' || text.length < 1 || text.length > 500 || forbiddenTextControlRe.test(text)) throw bad()
      return { op: 'text', text }
    }
    if (op === 'key') {
      shape('id,key,op,seq')
      const { key } = body
      if (typeof key !== 'string' || !allowedKeys.has(key)) throw bad()
      return { op: 'key', key: key as 'home' | 'enter' | 'backspace' | 'relaunch' }
    }
    shape('id,op,points,seq')
    const { points } = body
    const count = op === 'tap' || op === 'longpress' ? 2 : op === 'swipe' ? 4 : op === 'back' ? 0 : -1
    if (count < 0 || !Array.isArray(points) || points.length !== count ||
        !points.every((n, i) => Number.isInteger(n) && n >= 0 && n < (i % 2 ? this.screen.height : this.screen.width))) throw bad()
    return { op: op as 'tap' | 'swipe' | 'back' | 'longpress', points }
  }

  request(value: unknown, approvedDigest?: string, project = false) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad()
    const body = value as Record<string, unknown>
    const { id, op, seq } = body
    if (typeof id !== 'string' || !/^[0-9a-f]{48}$/.test(id) || typeof op !== 'string') throw bad()
    const shape = (keys: string) => {
      if (Object.keys(body).sort().join(',') !== keys) throw bad()
    }
    this.sweep()
    if (op === 'diagnostics') {
      shape('id,op')
      if (this.job && this.job.id === id) {
        const lastError = this.resolveLastError(this.job)
        return {
          stage: this.job.stopping ? 'ended' : this.job.stage,
          active: !this.job.stopping,
          ...(this.job.stopReason ? { stopReason: this.job.stopReason } : {}),
          logs: this.collectLogs(this.job),
          ...(lastError ? { lastError } : {}),
        }
      }
      if (this.lastClosed && this.lastClosed.id === id && this.now() - this.lastClosed.closedAt <= lastClosedTtlMs) {
        return {
          stage: 'ended',
          active: false,
          ...(this.lastClosed.stopReason ? { stopReason: this.lastClosed.stopReason } : {}),
          logs: this.lastClosed.logs,
          ...(this.lastClosed.lastError ? { lastError: this.lastClosed.lastError } : {}),
        }
      }
      throw this.endedError(id)
    }
    if (op === 'start' || op === 'video') {
      shape('id,op')
      if (this.job && (this.job.id !== id || this.job.stopping || this.job.digest !== approvedDigest ||
          this.job.project !== project || !!this.job.feed !== (op === 'video'))) throw error(409, 'LAB_BUSY')
      if (!this.job) this.open(id, op === 'video', approvedDigest, project)
      return { stage: this.job?.stage }
    }
    const j = this.job
    if (!j || id !== j.id || j.stopping) throw this.endedError(id)
    if (op === 'stop') { shape('id,op'); this.stop(j, 'client-stop'); return { stage: 'ended' } }
    if (op === 'renew' && j.feed) {
      shape('id,op,seq')
      const cur = j.feed.streamSeq
      const prev = j.feed.prevStreamSeq
      const validCurrent = validSeq(seq) && seq <= cur && cur - seq <= 36
      const validPrev = validSeq(seq) && prev > 0 && cur <= 36 && seq <= prev && prev - seq <= 36
      if (!validSeq(seq) || seq > j.seq || (!validCurrent && !validPrev)) throw bad()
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
    if (captured === undefined || this.now() - captured.at > (j.feed ? videoRecentMaxAge : maxAge) || !(j.png || j.identity) || j.pending)
      throw error(409, 'FRAME_CHANGED')
    if (op === 'enable') { shape('id,op,seq'); j.enabled = true; return { enabled: true } }
    const cmd = this.parseInputCommand(op, body, shape)
    if (!j.enabled || this.now() - j.lastCommand < minCommandIntervalMs) throw error(409, 'LAB_LOCKED')
    j.lastCommand = this.now()
    j.pending = true
    j.identity = undefined
    j.recent.clear()
    j.png = undefined
    const payload = cmd.op === 'text'
      ? { op: 'text', seq: captured.workerSeq, text: cmd.text }
      : cmd.op === 'key'
        ? { op: 'key', seq: captured.workerSeq, key: cmd.key }
        : { op: cmd.op, seq: captured.workerSeq, points: cmd.points }
    j.child.stdin.write(JSON.stringify(payload) + '\n')
    return { pending: true }
  }
}
