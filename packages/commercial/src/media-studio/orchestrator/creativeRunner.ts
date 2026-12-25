// Private installation only. gcli and its credential never leave the owner's container.
// Only the pinned programs below are executed; neither the model nor HTTP chooses paths/argv.
import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdtemp, open, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FlowBridgeHub } from '../../flow/hub.js'
import { audioDurationMs } from '../music/audioLength.js'
import { type CreativeJob, type Cue, isSoundJob, parseTranscript } from './creativeContract.js'

export interface CreativeOutput {
  bytes?: Buffer
  mime: string
  durationMs?: number
  cues?: Cue[]
}
export interface Source {
  soundRequestId?: string
  bytes?: Buffer
  mime?: string
  durationMs?: number
  flowJob?: string
}
export interface CreativeRunner {
  prepareSound?: (uid: string) => Promise<void>
  allowed: (uid: string) => boolean
  capabilities: (uid: string) => {
    sound?: { voice: boolean }
    audioOnly?: boolean
    sharedAudio?: boolean
    audioReady?: boolean
    openaiReady?: boolean
    apiMusicReady?: boolean
    subscriptionMusic?: boolean
    sharedEdge?: boolean
    sharedUpscale?: boolean
    sharedAmbient?: boolean
    sharedSfx?: boolean
    sfx: boolean
    engine: boolean
    upscale: boolean
    edge: boolean
    pooled?: boolean
  }
  run: (
    uid: string,
    job: CreativeJob,
    source: Source,
    signal: AbortSignal,
    sharedAudio?: boolean,
  ) => Promise<CreativeOutput>
}
const FLOW = '/opt/openclaude/flow-bridge/gflow-upstream'
const AUDIO_LIMIT = 32 * 1024 * 1024
const VIDEO_LIMIT = 256 * 1024 * 1024

// No media, text, tokens or provider output in process listings, exceptions or app logs.
export const GCLI_DRIVER = String.raw`
import sys, json, subprocess, tempfile, base64, os
from pathlib import Path
cfg=json.load(sys.stdin)
item=cfg["job"]
kind=item["kind"]
with tempfile.TemporaryDirectory(prefix="studio-") as folder:
 root=Path(folder)
 cmd=["/home/agent/.openclaude/bin/gcli","--timeout","170"]
 if kind=="captions":
  src=root/("source.wav" if cfg["mime"]=="audio/wav" else "source.mp3")
  src.write_bytes(base64.b64decode(cfg["audio"],validate=True))
  cmd += ["stt","-m","gemini-3.8-flash",str(src),"--timestamps","--out",str(root/"out.txt")]
 elif kind=="music":
  cmd += ["music","--out",str(root/"out.wav")]
  if item["instrumental"]: cmd+=["--instrumental"]
  if item.get("bpm"):cmd+=["--bpm",str(item["bpm"])]
  if item.get("lyrics"):cmd+=["--lyrics="+item["lyrics"]]
  cmd+=["--",item["prompt"]]
 elif kind in ("voice","dialogue"):
  src=root/"lines.txt"
  src.write_text(item["prompt"],encoding="utf-8")
  cmd+=["tts","--file",str(src),"--out",str(root/"out.wav"),"--voice",item["voice"]]
  if item.get("style"):cmd+=["--style="+item["style"]]
  if kind=="dialogue":cmd+=["--dialogue","--voice2",item["voice2"],"--speaker1","A","--speaker2","B"]
 else: raise ValueError()
 subprocess.run(cmd,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=210,check=True)
 matches=[x for x in root.glob("out*") if x.is_file() and not x.is_symlink()]
 if len(matches)!=1 or not 0<matches[0].stat().st_size<=33554432:raise ValueError()
 sys.stdout.buffer.write(matches[0].read_bytes())
`
function runFile(
  bin: string,
  args: string[],
  signal: AbortSignal,
  input?: string,
  sfxKey?: string,
): Promise<Buffer> {
  signal.throwIfAborted()
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    HOME: '/root',
  }
  if (sfxKey) env.ELEVENLABS_API_KEY = sfxKey
  return new Promise((resolve, reject) => {
    const p = execFile(
      bin,
      args,
      {
        encoding: 'buffer',
        signal,
        timeout: 330000,
        killSignal: 'SIGKILL',
        env,
        maxBuffer: input ? AUDIO_LIMIT : 1024 * 1024,
      },
      (err, stdout) => {
        if (err) reject(new Error('CREATIVE_PROVIDER_FAILED'))
        else resolve(stdout)
      },
    )
    p.stdin?.on('error', () => {}).end(input)
  })
}

export function localSound(job: Extract<CreativeJob, { kind: 'ambient' }>) {
  const samples = 24000 * job.seconds
  const b = pcmWave(samples)
  return fillSound(b, samples, job.sound)
}
export function pcmWave(samples: number) {
  const hz = 24000
  const b = Buffer.alloc(44 + samples * 2)
  b.write('RIFF')
  b.writeUInt32LE(b.length - 8, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(hz, 24)
  b.writeUInt32LE(hz * 2, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(samples * 2, 40)
  return b
}
function fillSound(
  b: Buffer,
  samples: number,
  sound: Extract<CreativeJob, { kind: 'ambient' }>['sound'],
) {
  const hz = 24000
  let slow = 0
  let mid = 0
  let drop = 0
  for (let n = 0; n < samples; n++) {
    const t = n / hz
    const v = Math.random() * 2 - 1
    slow += 0.035 * (v - slow)
    mid += 0.31 * (v - mid)
    drop = Math.random() < 0.001 ? 1 : drop * 0.991
    const oscillate = (freq: number) => Math.sin(2 * Math.PI * t * freq)
    const a =
      sound === 'wind'
        ? slow * (1.4 + 0.6 * oscillate(0.3) + 0.35 * oscillate(0.61))
        : sound === 'sea'
          ? (mid + slow) * (0.35 + 0.29 * oscillate(0.19))
          : sound === 'chime'
            ? (oscillate(660) + 0.45 * oscillate(990) + 0.28 * oscillate(1320)) *
              0.4 *
              Math.exp(-t * 2.4)
            : sound === 'impact'
              ? (oscillate(98 - 35 * t) + 0.55 * v) * 0.72 * Math.exp(-t * 9)
              : mid * 0.29 + v * 0.14 + drop * oscillate(1650) * 0.22
    b.writeInt16LE(
      Math.round(28000 * Math.min(1, t * 80, (samples - n) / 1200) * Math.tanh(a)),
      44 + n * 2,
    )
  }
  return b
}
async function boundedFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const st = await file.stat()
    if (!st.isFile() || st.size <= 0 || st.size > limit) throw new Error('CREATIVE_SIZE')
    return await file.readFile()
  } finally {
    await file.close()
  }
}
export function audioOutput(bytes: Buffer): CreativeOutput {
  const mime = bytes.toString('ascii', 0, 4) === 'RIFF' ? 'audio/wav' : 'audio/mpeg'
  const durationMs = audioDurationMs(mime, bytes)
  if (!durationMs) throw new Error('CREATIVE_AUDIO_FORMAT')
  return { bytes, mime, durationMs }
}
// Public text-to-speech adapter, independent of owner credentials and Google billing.
export async function edgeSpeech(job: Extract<CreativeJob, { kind: 'edge' }>, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), 'studio-edge-'))
  try {
    const path = join(dir, 'narration.txt')
    const out = join(dir, 'voice.mp3')
    await writeFile(path, job.prompt, { mode: 0o600 })
    await runFile(
      FLOW,
      [
        'voice',
        'tts',
        '--provider',
        'edge',
        '--voice',
        job.voice,
        '--text-file',
        path,
        '--out-file',
        out,
        '--json',
      ],
      signal,
    )
    return audioOutput(await boundedFile(out, AUDIO_LIMIT))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
// ElevenLabs SFX via pinned flow-bridge CLI; independent of personal gcli container.
export async function generateSfx(
  job: Extract<CreativeJob, { kind: 'sfx' }>,
  sfxKey: string,
  signal: AbortSignal,
): Promise<CreativeOutput> {
  const dir = await mkdtemp(join(tmpdir(), 'studio-sfx-'))
  try {
    const path = join(dir, 'sound.toml')
    await writeFile(
      path,
      `out = ${JSON.stringify(dir)}\n[[sounds]]\nid = "sound"\nprompt = ${JSON.stringify(job.prompt)}\nseconds = ${job.seconds}\n`,
      { mode: 0o600 },
    )
    await runFile(FLOW, ['audio', 'generate', path, '--json'], signal, undefined, sfxKey)
    const f = (await readdir(dir)).find((x) => /^sound\.(mp3|wav)$/.test(x))
    if (!f) throw new Error('SFX_MISSING')
    return audioOutput(await boundedFile(join(dir, f), AUDIO_LIMIT))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
export async function makePersonalRunner(
  hub?:
    | (Pick<FlowBridgeHub, 'isAllowed' | 'bridgeOnline' | 'view'> &
        Partial<Pick<FlowBridgeHub, 'poolView' | 'poolUpscaleOnline' | 'upscalePooled'>>)
    | null,
  sfxKey?: string,
  opts?: { personalStudio?: boolean },
): Promise<CreativeRunner> {
  const personalStudio = opts?.personalStudio ?? true
  const canRun = (path: string) =>
    access(path, constants.X_OK).then(
      () => true,
      () => false,
    )
  const [flow, docker, edgeInstalled] = await Promise.all([
    canRun(FLOW),
    canRun('/usr/bin/docker'),
    canRun('/opt/openclaude/flow-bridge/.venv/bin/edge-tts'),
  ])
  const allowed = (uid: string) =>
    personalStudio && Boolean(hub) && uid === '3' && hub!.isAllowed(uid)
  const capabilities = () => {
    const pooled = hub?.poolView?.()?.managed === true
    return {
      engine: personalStudio && docker,
      edge: flow && edgeInstalled,
      upscale: pooled
        ? Boolean(hub?.poolUpscaleOnline?.())
        : personalStudio && flow && Boolean(hub?.bridgeOnline()),
      sfx: flow && !!sfxKey,
      ...(pooled ? { pooled: true } : {}),
    }
  }
  return {
    allowed,
    capabilities,
    async run(uid, job, source, signal) {
      if (!allowed(uid) || isSoundJob(job)) throw new Error('CREATIVE_DISABLED')
      if (job.kind === 'edge') return edgeSpeech(job, signal)
      if (job.kind === 'ambient') return audioOutput(localSound(job))
      if (
        job.kind === 'music' ||
        job.kind === 'voice' ||
        job.kind === 'dialogue' ||
        job.kind === 'captions'
      ) {
        const input = JSON.stringify({
          job,
          mime: source.mime,
          audio: source.bytes?.toString('base64'),
        })
        const out = await runFile(
          '/usr/bin/docker',
          [
            'exec',
            '-i',
            '--user',
            '1000',
            'oc-v5-u3',
            '/usr/bin/python3',
            '-I',
            '-B',
            '-c',
            GCLI_DRIVER,
          ],
          signal,
          input,
        )
        if (job.kind === 'captions') {
          const cues = parseTranscript(out.toString('utf8'), (source.durationMs ?? 0) / 1000)
          return { mime: 'text/plain', cues, durationMs: source.durationMs }
        }
        return audioOutput(out)
      }
      if (job.kind === 'upscale' && hub?.poolView?.()?.managed === true && hub.upscalePooled) {
        if (!source.flowJob || !capabilities().upscale) throw new Error('MISSING_VIDEO')
        const out = await hub.upscalePooled(uid, source.flowJob, job.scale, signal)
        return out.durationMs !== undefined || source.durationMs === undefined
          ? out
          : { ...out, durationMs: source.durationMs }
      }
      if (job.kind === 'sfx') {
        if (!capabilities().sfx || !sfxKey) throw new Error('SFX_DISABLED')
        return generateSfx(job, sfxKey, signal)
      }
      const dir = await mkdtemp(join(tmpdir(), 'studio-tool-'))
      try {
        if (!hub || !source.flowJob || !capabilities().upscale) throw new Error('MISSING_VIDEO')
        // Only the owning Hub can resolve the opaque Flow identifiers, never the browser/LLM.
        const v = await hub.view(uid, source.flowJob, 0)
        const media = v?.flow_media_ids[0]
        const project = v?.flow_project_id
        const valid = /^[a-z0-9][a-z0-9_-]{7,127}$/i
        if (
          v?.status !== 'succeeded' ||
          v.kind !== 'video' ||
          !media ||
          !valid.test(media) ||
          !project ||
          !valid.test(project)
        )
          throw new Error('MISSING_VIDEO')
        await runFile(
          FLOW,
          [
            'video',
            'upscale',
            media,
            '--scale',
            job.scale,
            '--project',
            project,
            '--out',
            dir,
            '--profile',
            'default',
            '--json',
          ],
          signal,
        )
        const file = (await readdir(dir)).find((x) => x.endsWith('.mp4'))
        if (!file) throw new Error('VIDEO_MISSING')
        const bytes = await boundedFile(join(dir, file), VIDEO_LIMIT)
        if (bytes.toString('ascii', 4, 8) !== 'ftyp') throw new Error('VIDEO_INVALID')
        return {
          bytes,
          mime: 'video/mp4',
          durationMs: source.durationMs ?? (v.duration_sec ?? 5) * 1000,
        }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    },
  }
}
