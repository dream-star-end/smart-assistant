// Personal installation only. The server determines the job owner; no user
// or director input may select a binary, workspace, remote tool or resource.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MediaProviderError } from '../providers/types.js'
import { creativeJob, isSoundJob, type SoundJob } from './creativeContract.js'
import { audioOutput, type CreativeRunner } from './creativeRunner.js'

const live = '/opt/openclaude/openclaude-v5-selfhost-live/scripts/host/oc-sound.mjs'
const owner = '3'
type Reply = { ok: boolean; voice?: boolean; audio?: string; sidecar?: string }
type Call = (request: Record<string, unknown>, signal?: AbortSignal) => Promise<Reply>
const unavailable = () =>
  new MediaProviderError('STUDIO_PROVIDER_UNCONFIGURED', false, '官方 Sound 不可用，请刷新服务状态。')
const uncertain = () =>
  new MediaProviderError('SOUND_UNCERTAIN', false, 'Sound 结果未确认。请先核实创作记录，不会自动重试。')

const invoke: Call = (request, signal) => new Promise((resolve, reject) => {
  const status = request.op === 'status'
  const proc = execFile('/usr/bin/flock', [
    '-F', '-w', status ? '1' : '45', '-E', '75', live, '/usr/bin/node', live, '--studio',
  ], {
    cwd: '/', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/root', LANG: 'C.UTF-8' },
    encoding: 'utf8', timeout: status ? 25000 : 300000, maxBuffer: 32 * 1024 * 1024,
    killSignal: 'SIGTERM', signal,
  }, (err, stdout) => {
    // A provider response can contain signed download links. Never include
    // raw errors, stdout or stderr in task logs or browser messages.
    if (err?.code === 75) return reject(new MediaProviderError('SOUND_BUSY', true, 'Sound 正在处理其他创作。'))
    if (err) return reject(uncertain())
    try {
      const reply = JSON.parse(stdout) as Reply
      if (!reply?.ok) return reject(uncertain())
      resolve(reply)
    } catch { reject(uncertain()) }
  })
  proc.stdin?.on('error', () => {}).end(JSON.stringify({ ...request, uid: owner }))
})

const scenes = {
  rain: 'Gentle rain on a window', wind: 'Wind rustling through leaves',
  sea: 'Calm ocean waves on a beach', chime: 'A single soft chime', impact: 'A short resonant impact',
}
export function soundRequest(job: SoundJob) {
  switch (job.kind) {
    case 'voice':
      return { op: 'voice', description: job.prompt, profile: job.voice, style: job.style ?? '',
        seconds: job.seconds ?? Math.min(60, Math.max(3, Math.ceil(Array.from(job.prompt).length / 4) + 1)) }
    case 'ambient':
      return { op: 'ambient', description: scenes[job.sound], seconds: job.seconds }
    case 'sfx':
      return { op: 'sfx', description: job.prompt, seconds: job.seconds }
    case 'music':
      return { op: 'music', description: job.bpm ? job.prompt + '\nTempo: ' + job.bpm + ' BPM' : job.prompt,
        seconds: job.seconds ?? 20 }
  }
}

export function withOfficialSound(
  base: CreativeRunner, personal: boolean, root: string, call: Call = invoke,
): CreativeRunner {
  if (!personal) return base
  const eligible = (uid: string) => uid === owner && base.allowed(uid)
  let ready: { voice: boolean } | undefined
  let validUntil = 0
  let pending: Promise<void> | undefined
  const prepareSound = async (uid: string) => {
    if (!eligible(uid) || Date.now() < validUntil) return
    if (!pending) {
      pending = call({ op: 'status' }).then(result => {
        ready = result?.ok === true ? { voice: result.voice === true } : undefined
      }).catch(() => { ready = undefined }).finally(() => {
        validUntil = Date.now() + (ready ? 300_000 : 20_000)
        pending = undefined
      })
    }
    await pending
  }

  return {
    ...base, prepareSound,
    capabilities(uid) {
      const cap = base.capabilities(uid)
      return eligible(uid) && ready ? { ...cap, sound: ready } : cap
    },
    async run(uid, input, source, signal, shared) {
      if (!isSoundJob(input)) return base.run(uid, input, source, signal, shared)
      if (!eligible(uid) || shared || !source.soundRequestId) throw unavailable()
      signal.throwIfAborted()
      const job = creativeJob.parse(input)
      if (!isSoundJob(job)) throw unavailable()
      await prepareSound(uid)
      if (!ready || !eligible(uid) || (job.kind === 'voice' && !ready.voice)) throw unavailable()
      // Exclusive receipt survives re-lease/restart. A fresh user-requested
      // take has its own task id. Do not repeat uncertain subscription calls.
      const dir = join(root, '.sound-private', owner)
      const key = createHash('sha256').update(source.soundRequestId).digest('hex')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      signal.throwIfAborted()
      const path = join(dir, key + '.dat')
      let created = false
      let callStarted = false
      try {
        await writeFile(path, '', { flag: 'wx', mode: 0o600 })
        created = true
        signal.throwIfAborted()
        callStarted = true
        const response = await call(soundRequest(job), signal)
        signal.throwIfAborted()
        if (!response.ok || !response.audio || !response.sidecar) throw uncertain()
        const wav = Buffer.from(response.audio, 'base64')
        const dat = Buffer.from(response.sidecar, 'base64')
        if (!dat.length || wav.toString('ascii', 8, 12) !== 'WAVE') throw uncertain()
        const output = audioOutput(wav)
        if (output.mime !== 'audio/wav') throw uncertain()
        await writeFile(path, dat, { mode: 0o600 })
        return output
      } catch (err) {
        const isBusy = err instanceof MediaProviderError && err.code === 'SOUND_BUSY'
        if (created && (isBusy || !callStarted)) {
          await unlink(path).catch(() => {})
        }
        signal.throwIfAborted()
        if (err instanceof MediaProviderError) throw err
        throw uncertain()
      }
    },
  }
}
