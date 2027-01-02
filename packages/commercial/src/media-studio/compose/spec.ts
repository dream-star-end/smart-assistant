/**
 * Media studio compose sandbox — typed operations → ffmpeg / ffprobe argv (OCV5-588).
 *
 * Everything that reaches the sandbox is built here from typed, range-clamped
 * input. No caller-supplied string is ever interpolated into a filter graph
 * except validated basenames under /work/in; user-visible text (subtitles) only
 * travels inside the ASS file (see ass.ts). The runner executes argv arrays
 * without a shell.
 */

import { isVideoCanvas, isVideoFps, type VideoFps } from '../videoFormat.js'
import { type AudioMix, type Bed, MAX_MIX_POINTS, mixBeds, mixFilters, readAudioMix } from './audioMix.js'

export const SANDBOX_IN = '/work/in'
export const SANDBOX_OUT = '/work/out'
export const BASENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

export class ComposeSpecError extends Error {
  readonly code = 'COMPOSE_INVALID'
  constructor(message: string) {
    super(message)
    this.name = 'ComposeSpecError'
  }
}

export function assertBasename(name: string, what = 'file'): string {
  if (typeof name !== 'string' || !BASENAME_RE.test(name) || name.includes('..')) {
    throw new ComposeSpecError(
      `${what} must be a plain file name, got ${JSON.stringify(String(name).slice(0, 40))}`,
    )
  }
  return name
}

function finite(n: unknown, what: string): number {
  if (typeof n !== 'number' || !Number.isFinite(n))
    throw new ComposeSpecError(`${what} must be a finite number`)
  return n
}

function inRange(n: unknown, min: number, max: number, what: string): number {
  const v = finite(n, what)
  if (v < min || v > max)
    throw new ComposeSpecError(`${what} must be in [${min}, ${max}], got ${v}`)
  return v
}

/** Fixed-precision formatting so no exponent / locale artefacts reach ffmpeg. */
export function num(n: number, digits = 3): string {
  const s = n.toFixed(digits)
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s
}

const inPath = (name: string) => `${SANDBOX_IN}/${assertBasename(name)}`
const outPath = (name: string) => `${SANDBOX_OUT}/${assertBasename(name, 'output')}`

export interface LoudnormMeasured {
  inputI: number
  inputTp: number
  inputLra: number
  inputThresh: number
  targetOffset?: number
}

export type ComposeOp =
  | { op: 'probe'; file: string }
  | { op: 'frames'; file: string; times: number[] }
  | { op: 'filmstrip'; file: string; durationSec: number; count: number; height: number }
  | { op: 'waveform_pcm'; file: string }
  | {
      op: 'scene_detect'
      file: string
      maxDurationSec?: number
      sceneThreshold?: number
      blackDurationSec?: number
      freezeDurationSec?: number
    }
  | { op: 'loudnorm_measure'; file: string; targetLufs?: number }
  | { op: 'upscale'; file: string; mediaKind: 'video' | 'image'; width: number; height: number }
  | { op: 'review_proxy'; file: string; maxDurationSec?: number; fps?: number; height?: number }
  | { op: 'review_audio'; file: string; maxDurationSec?: number }
  | { op: 'speech_track'; file: string }
  | { op: 'compose'; spec: ComposeSpec }

export interface ComposeSpec {
  width: number
  height: number
  fps: VideoFps
  clips: Array<{
    file: string
    inSec: number
    outSec: number
    /** Per-clip seam transition entering clip i (i >= 1). Defaults to spec.transitions?.kind ?? 'cut'. */
    seam?: 'cut' | 'fade'
    /** Explicit flag that this video file has an audio stream (safe to open an audio-only -vn input). */
    hasAudio?: boolean
  }>
  transitions?: { kind: 'cut' | 'fade'; durSec?: number }
  /** Optional gain in [-40, 0] dB to preserve native audio from clips marked hasAudio === true. */
  clipAudioGainDb?: number
  grade?: 'none' | 'warm' | 'cool' | 'film'
  subtitles?: { file: string; burn: boolean }
  voice?: Array<AudioMix & {
    /** Legacy unspecified entries are dialogue; ambient and extra scores bypass the key bus. */
    bed?: boolean
    file: string
    startSec: number
    gainDb?: number
    tempo?: number
    inSec?: number
    outSec?: number
    durationSec?: number
    fadeInSec?: number
    fadeOutSec?: number
  }>
  music?: { file: string } & MusicEdit
  loudness?: { targetLufs: number; measured?: LoudnormMeasured }
}

/**
 * How the project's music is cut into the film (OCV5-591 M1, MUSIC-PLAN §3). Every field is
 * optional. Without placement/trim fields, fit the whole track to the finished cut. Explicit
 * placements play once unless loop is set; never move a cue earlier to fill the film.
 */
export interface MusicEdit extends AudioMix {
  gainDb?: number
  fadeInSec?: number
  fadeOutSec?: number
  /** Where the music starts / ends in the film (seconds of the cut). */
  startSec?: number
  endSec?: number
  /** Which part of the track is used (trim). */
  inSec?: number
  outSec?: number
  /** Repeat the trimmed part until endSec, joining repeats with a crossfade. Needs outSec. */
  loop?: { crossfadeSec?: number }
}

function checkedMix(raw: object): AudioMix {
  try {
    return readAudioMix(raw)
  } catch (err) {
    throw new ComposeSpecError(err instanceof Error ? err.message : 'invalid audio mix')
  }
}

const MUSIC_LOOP_MAX_REPEATS = 24

/** Copies of the looped part needed to fill `span` seconds (crossfades overlap by `xf`). */
function loopRepeats(span: number, part: number, xf: number): number {
  return Math.max(1, Math.ceil((span - xf) / (part - xf)))
}
const tooManyRepeats = () =>
  new ComposeSpecError(
    `music.loop would need more than ${MUSIC_LOOP_MAX_REPEATS} repeats; use a longer part of the track`,
  )

/** Validates a music edit (also used by the HTTP API before it is stored). Returns a clean copy. */
export function validateMusicEdit(raw: unknown): MusicEdit {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new ComposeSpecError('music edit must be an object')
  const m = raw as Record<string, unknown>
  const known = new Set([
    'gainDb',
    'duckDb',
    'effects',
    'gainKeyframes',
    'fadeInSec',
    'fadeOutSec',
    'startSec',
    'endSec',
    'inSec',
    'outSec',
    'loop',
    'duck',
    'file',
  ])
  for (const k of Object.keys(m))
    if (!known.has(k)) throw new ComposeSpecError(`music.${k} is not supported`)
  const out: MusicEdit = checkedMix(m)
  const opt = (k: keyof MusicEdit, lo: number, hi: number) => {
    if (m[k] !== undefined) (out as Record<string, number>)[k] = inRange(m[k], lo, hi, `music.${k}`)
  }
  opt('gainDb', -40, 6)
  opt('fadeInSec', 0, 10)
  opt('fadeOutSec', 0, 10)
  opt('startSec', 0, LIMITS.maxTotalSec)
  opt('endSec', 0, LIMITS.maxTotalSec)
  opt('inSec', 0, LIMITS.maxTotalSec)
  opt('outSec', 0, LIMITS.maxTotalSec)
  if (out.endSec !== undefined && out.endSec - (out.startSec ?? 0) < 1)
    throw new ComposeSpecError('music must play for at least 1 s (endSec after startSec)')
  if (out.outSec !== undefined && out.outSec - (out.inSec ?? 0) < 1)
    throw new ComposeSpecError('music.outSec must be at least 1 s after inSec')
  if (m.loop !== undefined) {
    if (!m.loop || typeof m.loop !== 'object' || Array.isArray(m.loop))
      throw new ComposeSpecError('music.loop must be an object')
    if (out.outSec === undefined)
      throw new ComposeSpecError('music.loop needs outSec (the part to repeat)')
    const l = m.loop as Record<string, unknown>
    const xf =
      l.crossfadeSec === undefined ? 0 : inRange(l.crossfadeSec, 0, 5, 'music.loop.crossfadeSec')
    if (xf * 2 >= out.outSec - (out.inSec ?? 0))
      throw new ComposeSpecError('music.loop.crossfadeSec must be under half the looped part')
    out.loop = { crossfadeSec: xf }
    // Known span: refuse now rather than at compose time (code r1 P1: no silent tail).
    if (out.endSec !== undefined) {
      const span = out.endSec - (out.startSec ?? 0)
      if (loopRepeats(span, out.outSec - (out.inSec ?? 0), xf) > MUSIC_LOOP_MAX_REPEATS)
        throw tooManyRepeats()
    }
  }
  return out
}

export interface BuiltCommand {
  /** argv[0] is the binary inside the sandbox image. */
  argv: string[]
  timeoutMs: number
  /** Total disk reservation for this step: per-file cap × outputs. */
  maxOutputBytes: number
  /** Per-output byte cap (-fs for streams; bounded by scaling for single images). */
  perFileCapBytes: number
  /** Files the runner must find in /work/out afterwards (basenames). */
  outputs: string[]
  /** ffprobe writes JSON to stdout instead of a file. */
  stdoutJson?: boolean
  /** Return bounded stderr text in ComposeResult (e.g. scdet / blackdetect / loudnorm JSON). */
  captureStderr?: boolean
}

export const OUTPUT_CAP = {
  final: 512 * 1024 * 1024,
  image: 20 * 1024 * 1024,
  pcm: 16 * 1024 * 1024,
  reviewProxy: 4 * 1024 * 1024,
  reviewAudio: 4 * 1024 * 1024,
  speechTrack: 6 * 1024 * 1024,
} as const

export const LIMITS = {
  maxFrames: 12,
  maxFilmstrip: 24,
  maxClips: 40,
  maxVoice: 60,
  maxClipSec: 60,
  maxTotalSec: 600,
} as const

/** speech_track produces tag-free MPEG-2 Layer III, 32 kb/s at 16 kHz, mono. */
export function isSpeechTrackHeader(b: Buffer): boolean {
  return b.length >= 4 && b[0] === 0xff && b[1] === 0xf3 &&
    (b[2]! & 0xfc) === 0x48 && (b[3]! & 0xc0) === 0xc0
}

const GRADES: Record<NonNullable<ComposeSpec['grade']>, string | null> = {
  none: null,
  warm: 'eq=saturation=1.06:gamma_r=1.04:gamma_b=0.97',
  cool: 'eq=saturation=1.02:gamma_r=0.97:gamma_b=1.05',
  // Stay in native YUV420p (eq) rather than curves, which forces full-frame yuv420p->gbrp->yuv420p
  // conversion on every frame and adds ~30% wall-time on multi-minute 1080p renders.
  film: 'eq=contrast=1.08:brightness=-0.01:saturation=0.92:gamma=0.98',
}

const COMPOSE_TIMEOUT_MIN_MS = 600_000 // limit-registered: studio.compose.timeout_min_ms
const COMPOSE_TIMEOUT_MAX_MS = 1_800_000 // limit-registered: studio.compose.timeout_max_ms

/** Scale compose timeout with output duration, resolution, and clip graph size (10m..30m). */
export function composeTimeoutMs(
  totalSec: number,
  width: number,
  height: number,
  clipCount: number,
): number {
  const pixelFactor = Math.max(1, (width * height) / (1920 * 1080))
  const estMs = Math.ceil((totalSec * 3_500 + clipCount * 10_000) * pixelFactor) + 120_000
  return Math.max(COMPOSE_TIMEOUT_MIN_MS, Math.min(COMPOSE_TIMEOUT_MAX_MS, estMs))
}

/** Omit zero-duration filters: afade otherwise falls back to its default sample count. */
function musicFades(m: MusicEdit, span: number): string {
  const fi = Math.min(m.fadeInSec ?? 1, span / 2)
  const fo = Math.min(m.fadeOutSec ?? 2.5, span / 2)
  return (
    (fi >= 0.001 ? `,afade=t=in:st=0:d=${num(fi)}` : '') +
    (fo >= 0.001 ? `,afade=t=out:st=${num(span - fo)}:d=${num(fo)}` : '')
  )
}

/**
 * No placement: use decoded EOF, not catalog duration (MP3 padding, replacement takes).
 * Blend the first 100 ms into the tail once; each repeat resumes just after that head.
 * Keep one bounded cycle, not one graph branch per repeat. A longer track never reaches
 * the join before the cut. Reset timestamps after aloop so fades follow output samples.
 */
function autoMusic(input: number, m: MusicEdit, totalSec: number): string[] {
  const xf = 0.1
  const samples = Math.ceil(totalSec * 48000)
  // Even a sub-200 ms source leaves at least one crossfade's worth of samples per cycle.
  const loops = Math.ceil(totalSec / xf)
  return [
    `[${input}:a:0]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=mono|stereo,` +
      `asetpts=N/SR/TB,atrim=end=${num(totalSec + xf)},apad=whole_dur=${num(2 * xf)},asplit=2[mbed][mhead]`,
    `[mhead]atrim=end=${num(xf)}[mjoin]`,
    `[mbed][mjoin]acrossfade=d=${num(xf)}:c1=tri:c2=tri,` +
      `aloop=loop=${loops}:start=${xf * 48000}:size=${samples},asetpts=N/SR/TB,` +
      `atrim=end=${num(totalSec)},volume=${num(m.gainDb ?? -8, 2)}dB${mixFilters(m)}${musicFades(m, totalSec)}[mus]`,
  ]
}

/** Explicit [inSec, outSec) of the source in [startSec, endSec) of the film. */
function musicPlacement(input: number, m: MusicEdit, totalSec: number): string[] {
  if (
    m.startSec === undefined &&
    m.endSec === undefined &&
    m.inSec === undefined &&
    m.outSec === undefined &&
    !m.loop
  ) {
    return autoMusic(input, m, totalSec)
  }

  const start = Math.min(m.startSec ?? 0, totalSec)
  const end = Math.min(m.endSec ?? totalSec, totalSec)
  const part = m.outSec !== undefined ? m.outSec - (m.inSec ?? 0) : undefined
  const span = Math.min(end - start, !m.loop && part !== undefined ? part : totalSec)
  const graph: string[] = []
  const trim = `atrim=start=${num(m.inSec ?? 0)}${m.outSec !== undefined ? `:end=${num(m.outSec)}` : ''},asetpts=PTS-STARTPTS`
  graph.push(`[${input}:a:0]aresample=48000,${trim},volume=${num(m.gainDb ?? -8, 2)}dB[mtrim]`)
  let body = 'mtrim'
  if (m.loop && part !== undefined) {
    const xf = m.loop.crossfadeSec ?? 0
    const repeats = loopRepeats(span, part, xf)
    // Never cap silently: a capped loop would leave the rest of the span without music.
    if (repeats > MUSIC_LOOP_MAX_REPEATS) throw tooManyRepeats()
    if (repeats > 1) {
      const copies = Array.from({ length: repeats }, (_, i) => `mrep${i}`)
      graph.push(`[mtrim]asplit=${repeats}${copies.map((c) => `[${c}]`).join('')}`)
      if (xf > 0) {
        let prev = copies[0]!
        for (let i = 1; i < repeats; i++) {
          const out = `mloop${i}`
          graph.push(`[${prev}][${copies[i]}]acrossfade=d=${num(xf)}:c1=tri:c2=tri[${out}]`)
          prev = out
        }
        body = prev
      } else {
        graph.push(`${copies.map((c) => `[${c}]`).join('')}concat=n=${repeats}:v=0:a=1[mloop]`)
        body = 'mloop'
      }
    }
  }
  const delayMs = Math.round(start * 1000)
  graph.push(
    `[${body}]atrim=end=${num(span)}${mixFilters(m)}${musicFades(m, span)}` +
      `${delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : ''},apad=whole_dur=${num(totalSec)}[mus]`,
  )
  return graph
}

export function buildCommand(op: ComposeOp): BuiltCommand {
  return boundThreads(buildUnbounded(op))
}

/**
 * Pin ffmpeg's thread pools (Codex Sol r1 P1): left on auto, every input opens a decoder with
 * ~one thread per host core, so 40 clips on a 16-core host need 640 threads and hit the sandbox's
 * PidsLimit 256. One decoder thread per input, two filter threads and four encoder threads keep a
 * maximal compose (40 clips + 24 voice + music) near 80 threads.
 */
function boundThreads(cmd: BuiltCommand): BuiltCommand {
  if (cmd.argv[0] !== 'ffmpeg') return cmd
  const argv: string[] = []
  cmd.argv.forEach((a, i) => {
    if (a === '-i') argv.push('-threads', '1')
    if (a === '-c:v' && cmd.argv[i + 1] === 'libx264')
      argv.push('-threads', String(ENCODER_THREADS))
    argv.push(a)
  })
  argv.splice(1, 0, '-filter_threads', '2', '-filter_complex_threads', '2')
  return { ...cmd, argv }
}

const ENCODER_THREADS = 4

/** The film's audio as the AAC encoder receives it, whatever the narration and music files are. */
export const AUDIO_OUT_FORMAT = 'sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'

function buildUnbounded(op: ComposeOp): BuiltCommand {
  switch (op.op) {
    case 'probe':
      return {
        argv: [
          'ffprobe',
          '-v',
          'error',
          '-print_format',
          'json',
          '-show_format',
          '-show_streams',
          inPath(op.file),
        ],
        timeoutMs: 30_000,
        maxOutputBytes: 0,
        perFileCapBytes: 0,
        outputs: [],
        stdoutJson: true,
      }
    case 'frames':
      return buildFrames(op)
    case 'filmstrip': {
      const dur = inRange(op.durationSec, 0.5, LIMITS.maxTotalSec, 'durationSec')
      const count = Math.trunc(inRange(op.count, 2, LIMITS.maxFilmstrip, 'count'))
      const height = Math.trunc(inRange(op.height, 32, 360, 'height'))
      return {
        argv: [
          'ffmpeg',
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
          '-t',
          num(dur),
          '-i',
          inPath(op.file),
          '-vf',
          // Each tile ≤ 640x360 → ≤ 24 × 640 × 360 rgb24 ≈ 16.6 MB, under OUTPUT_CAP.image.
          `fps=${num(count / dur, 4)},scale=w=640:h=${height}:force_original_aspect_ratio=decrease,tile=${count}x1`,
          '-pix_fmt',
          'rgb24',
          '-frames:v',
          '1',
          '-fs',
          String(OUTPUT_CAP.image),
          outPath('filmstrip.png'),
        ],
        timeoutMs: 60_000,
        maxOutputBytes: OUTPUT_CAP.image,
        perFileCapBytes: OUTPUT_CAP.image,
        outputs: ['filmstrip.png'],
      }
    }
    case 'waveform_pcm':
      // 8 kHz mono s16le; peaks are computed in node from the raw file.
      return {
        argv: [
          'ffmpeg',
          '-hide_banner',
          '-loglevel',
          'error',
          '-nostdin',
          '-y',
          '-t',
          String(LIMITS.maxTotalSec),
          '-i',
          inPath(op.file),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '8000',
          '-f',
          's16le',
          '-fs',
          String(OUTPUT_CAP.pcm),
          outPath('pcm.raw'),
        ],
        timeoutMs: 60_000,
        maxOutputBytes: OUTPUT_CAP.pcm,
        perFileCapBytes: OUTPUT_CAP.pcm,
        outputs: ['pcm.raw'],
      }
    case 'scene_detect':
      return buildSceneDetect(op)
    case 'loudnorm_measure':
      return buildLoudnormMeasure(op)
    case 'upscale':
      return buildUpscale(op)
    case 'review_proxy':
      return buildReviewProxy(op)
    case 'review_audio':
      return buildReviewAudio(op)
    case 'speech_track':
      // Unlike review_audio this is a full transcription source. Never use -t,
      // optional mapping or metadata from the original. A cap hit fails collection.
      return {
        argv: [
          'ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-xerror',
          '-protocol_whitelist', 'file',
          '-format_whitelist', 'mov,mp3,ogg,matroska,webm,wav,aac,flac',
          '-i', inPath(op.file), '-vn', '-map', '0:a:0',
          '-map_metadata', '-1', '-map_chapters', '-1',
          '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k',
          '-write_xing', '0', '-id3v2_version', '0',
          '-fs', String(OUTPUT_CAP.speechTrack), outPath('speech.mp3'),
        ],
        timeoutMs: 120_000,
        maxOutputBytes: OUTPUT_CAP.speechTrack,
        perFileCapBytes: OUTPUT_CAP.speechTrack,
        outputs: ['speech.mp3'],
      }
    case 'compose':
      return buildCompose(op.spec)
  }
}

function buildFrames(op: Extract<ComposeOp, { op: 'frames' }>): BuiltCommand {
  if (!Array.isArray(op.times) || op.times.length < 1 || op.times.length > LIMITS.maxFrames) {
    throw new ComposeSpecError(`frames needs 1..${LIMITS.maxFrames} time points`)
  }
  const argv = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  const outputs: string[] = []
  op.times.forEach((t, i) => {
    const sec = inRange(t, 0, LIMITS.maxTotalSec, `times[${i}]`)
    const name = `frame-${i}.png`
    argv.push('-ss', num(sec), '-i', inPath(op.file))
    outputs.push(name)
  })
  op.times.forEach((_t, i) => {
    argv.push(
      '-map',
      `${i}:v:0`,
      // PNG (image2) cannot be capped by -fs: bound the pixels instead. 1920x1920 rgb24 is at
      // most ~11 MB uncompressed, well under OUTPUT_CAP.image (code r1 P1-5).
      '-vf',
      'scale=w=1920:h=1920:force_original_aspect_ratio=decrease',
      '-pix_fmt',
      'rgb24',
      '-frames:v',
      '1',
      '-fs',
      String(OUTPUT_CAP.image),
      outPath(`frame-${i}.png`),
    )
  })
  return {
    argv,
    timeoutMs: 60_000,
    outputs,
    maxOutputBytes: OUTPUT_CAP.image * op.times.length,
    perFileCapBytes: OUTPUT_CAP.image,
  }
}

function buildUpscale(op: Extract<ComposeOp, { op: 'upscale' }>): BuiltCommand {
  if (op.mediaKind !== 'video' && op.mediaKind !== 'image') {
    throw new ComposeSpecError('upscale mediaKind must be video or image')
  }
  const w = Math.trunc(inRange(op.width, 64, 3840, 'width'))
  const h = Math.trunc(inRange(op.height, 64, 2160, 'height'))
  if (op.mediaKind === 'video') {
    const is4k = w > 1920 || h > 1080
    const vf = `scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=ceil(iw/2)*2:ceil(ih/2)*2,unsharp=5:5:0.75:5:5:0.0`
    return {
      argv: [
        'ffmpeg',
        '-hide_banner',
        '-loglevel',
        'error',
        '-nostdin',
        '-y',
        '-t',
        String(LIMITS.maxTotalSec),
        '-i',
        inPath(op.file),
        '-vf',
        vf,
        '-c:v',
        'libx264',
        '-preset',
        is4k ? 'superfast' : 'veryfast',
        '-crf',
        '19',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'copy',
        '-fs',
        String(OUTPUT_CAP.final),
        '-movflags',
        '+faststart',
        outPath('upscaled.mp4'),
      ],
      timeoutMs: is4k ? 600_000 : 300_000,
      maxOutputBytes: OUTPUT_CAP.final,
      perFileCapBytes: OUTPUT_CAP.final,
      outputs: ['upscaled.mp4'],
    }
  }
  const vf = `scale=w=${w}:h=${h}:force_original_aspect_ratio=decrease:flags=lanczos,unsharp=5:5:0.75:5:5:0.0`
  const imgCap = OUTPUT_CAP.image * 2
  return {
    argv: [
      'ffmpeg',
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-i',
      inPath(op.file),
      '-vf',
      vf,
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      outPath('upscaled.png'),
    ],
    timeoutMs: 60_000,
    maxOutputBytes: imgCap,
    perFileCapBytes: imgCap,
    outputs: ['upscaled.png'],
  }
}

function buildReviewProxy(op: Extract<ComposeOp, { op: 'review_proxy' }>): BuiltCommand {
  const dur = inRange(op.maxDurationSec ?? 60, 1, 90, 'maxDurationSec')
  const fps = inRange(op.fps ?? 2, 0.5, 4, 'fps')
  const height = Math.trunc(inRange(op.height ?? 360, 180, 480, 'height'))
  return {
    argv: [
      'ffmpeg',
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-t',
      num(dur),
      '-i',
      inPath(op.file),
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      '-vf',
      `scale=w=-2:h=${height}:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2`,
      '-r',
      num(fps),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '30',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-ac',
      '1',
      '-ar',
      '24000',
      '-b:a',
      '48k',
      '-movflags',
      '+faststart',
      '-fs',
      String(OUTPUT_CAP.reviewProxy),
      outPath('review.mp4'),
    ],
    timeoutMs: 60_000,
    maxOutputBytes: OUTPUT_CAP.reviewProxy,
    perFileCapBytes: OUTPUT_CAP.reviewProxy,
    outputs: ['review.mp4'],
  }
}

function buildReviewAudio(op: Extract<ComposeOp, { op: 'review_audio' }>): BuiltCommand {
  const dur = inRange(op.maxDurationSec ?? 60, 1, 60, 'maxDurationSec')
  return {
    argv: [
      'ffmpeg',
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-y',
      '-t',
      num(dur),
      '-i',
      inPath(op.file),
      '-vn',
      '-map',
      '0:a:0',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-f',
      'wav',
      '-fs',
      String(OUTPUT_CAP.reviewAudio),
      outPath('audio.wav'),
    ],
    timeoutMs: 45_000,
    maxOutputBytes: OUTPUT_CAP.reviewAudio,
    perFileCapBytes: OUTPUT_CAP.reviewAudio,
    outputs: ['audio.wav'],
  }
}

function buildSceneDetect(op: Extract<ComposeOp, { op: 'scene_detect' }>): BuiltCommand {
  const maxDur = inRange(op.maxDurationSec ?? 120, 1, 600, 'maxDurationSec')
  const thresh = inRange(op.sceneThreshold ?? 12, 2, 60, 'sceneThreshold')
  const blackDur = inRange(op.blackDurationSec ?? 0.25, 0.05, 5, 'blackDurationSec')
  const freezeDur = inRange(op.freezeDurationSec ?? 0.6, 0.2, 10, 'freezeDurationSec')
  return {
    argv: [
      'ffmpeg',
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-y',
      '-t',
      num(maxDur),
      '-i',
      inPath(op.file),
      '-vf',
      `scdet=t=${num(thresh)},blackdetect=d=${num(blackDur)}:pic_th=0.98,freezedetect=n=-60dB:d=${num(freezeDur)}`,
      '-an',
      '-f',
      'null',
      '-',
    ],
    timeoutMs: 90_000,
    maxOutputBytes: 0,
    perFileCapBytes: 0,
    outputs: [],
    captureStderr: true,
  }
}

function buildLoudnormMeasure(op: Extract<ComposeOp, { op: 'loudnorm_measure' }>): BuiltCommand {
  const lufs = inRange(op.targetLufs ?? -16, -24, -10, 'targetLufs')
  return {
    argv: [
      'ffmpeg',
      '-hide_banner',
      '-loglevel',
      'info',
      '-nostdin',
      '-y',
      '-t',
      String(LIMITS.maxTotalSec),
      '-i',
      inPath(op.file),
      '-vn',
      '-af',
      `loudnorm=I=${num(lufs, 1)}:TP=-1.5:LRA=11:print_format=json`,
      '-f',
      'null',
      '-',
    ],
    timeoutMs: 90_000,
    maxOutputBytes: 0,
    perFileCapBytes: 0,
    outputs: [],
    captureStderr: true,
  }
}

function validateLoudnormMeasured(m: LoudnormMeasured): void {
  inRange(m.inputI, -70, 0, 'loudness.measured.inputI')
  inRange(m.inputTp, -50, 12, 'loudness.measured.inputTp')
  inRange(m.inputLra, 0, 40, 'loudness.measured.inputLra')
  inRange(m.inputThresh, -80, 0, 'loudness.measured.inputThresh')
  if (m.targetOffset !== undefined)
    inRange(m.targetOffset, -24, 24, 'loudness.measured.targetOffset')
}

function loudnormFilter(loudness?: ComposeSpec['loudness']): string {
  const lufs = loudness?.targetLufs ?? -16
  const base = `loudnorm=I=${num(lufs, 1)}:TP=-1.5:LRA=11`
  const m = loudness?.measured
  if (!m) return base
  const offsetPart = m.targetOffset !== undefined ? `:offset=${num(m.targetOffset, 2)}` : ''
  return (
    `${base}:measured_I=${num(m.inputI, 2)}:measured_TP=${num(m.inputTp, 2)}` +
    `:measured_LRA=${num(m.inputLra, 2)}:measured_thresh=${num(m.inputThresh, 2)}:linear=true${offsetPart}`
  )
}

function validateSpec(spec: ComposeSpec): void {
  if (!isVideoCanvas(spec.width, spec.height)) {
    throw new ComposeSpecError('unsupported resolution: use an even-pixel standard canvas up to 4K')
  }
  if (!isVideoFps(spec.fps)) throw new ComposeSpecError('fps must be 24, 25, 30, 50 or 60')
  if (!Array.isArray(spec.clips) || spec.clips.length < 1 || spec.clips.length > LIMITS.maxClips) {
    throw new ComposeSpecError(`clips must have 1..${LIMITS.maxClips} entries`)
  }
  let total = 0
  spec.clips.forEach((c, i) => {
    assertBasename(c.file, `clips[${i}].file`)
    const a = inRange(c.inSec, 0, LIMITS.maxTotalSec, `clips[${i}].inSec`)
    const b = inRange(c.outSec, 0, LIMITS.maxTotalSec, `clips[${i}].outSec`)
    if (b - a < 0.5 || b - a > LIMITS.maxClipSec)
      throw new ComposeSpecError(`clips[${i}] length must be 0.5..${LIMITS.maxClipSec}s`)
    if (c.seam !== undefined && !['cut', 'fade'].includes(c.seam))
      throw new ComposeSpecError(`clips[${i}].seam must be cut or fade`)
    if (c.hasAudio !== undefined && typeof c.hasAudio !== 'boolean')
      throw new ComposeSpecError(`clips[${i}].hasAudio must be a boolean`)
    total += b - a
  })
  if (total > LIMITS.maxTotalSec)
    throw new ComposeSpecError(`total length must be <= ${LIMITS.maxTotalSec}s`)
  if (spec.transitions) {
    if (!['cut', 'fade'].includes(spec.transitions.kind))
      throw new ComposeSpecError('transition kind must be cut or fade')
    if (spec.transitions.durSec !== undefined)
      inRange(spec.transitions.durSec, 0.2, 1, 'transitions.durSec')
  }
  if (spec.clipAudioGainDb !== undefined)
    inRange(spec.clipAudioGainDb, -40, 0, 'clipAudioGainDb')
  if (spec.grade !== undefined && !(spec.grade in GRADES))
    throw new ComposeSpecError('unknown grade preset')
  if (spec.subtitles) assertBasename(spec.subtitles.file, 'subtitles.file')
  let mixPoints = 0
  if (spec.voice) {
    if (!Array.isArray(spec.voice) || spec.voice.length > LIMITS.maxVoice)
      throw new ComposeSpecError(`voice must have <= ${LIMITS.maxVoice} entries`)
    spec.voice.forEach((v, i) => {
      if (v.bed !== undefined && typeof v.bed !== 'boolean')
        throw new ComposeSpecError('voice.bed must be boolean')
      mixPoints += checkedMix(v).gainKeyframes?.length ?? 0
      assertBasename(v.file, `voice[${i}].file`)
      inRange(v.startSec, 0, LIMITS.maxTotalSec, `voice[${i}].startSec`)
      if (v.tempo !== undefined) inRange(v.tempo, 1, 1.12, 'voice.tempo')
      if (v.gainDb !== undefined) inRange(v.gainDb, -30, 12, `voice[${i}].gainDb`)
      const vIn =
        v.inSec !== undefined ? inRange(v.inSec, 0, LIMITS.maxTotalSec, `voice[${i}].inSec`) : 0
      if (v.outSec !== undefined) {
        const vOut = inRange(v.outSec, 0, LIMITS.maxTotalSec, `voice[${i}].outSec`)
        if (vOut <= vIn)
          throw new ComposeSpecError(`voice[${i}].outSec must be greater than inSec`)
      }
      if (v.durationSec !== undefined)
        inRange(v.durationSec, 0.1, LIMITS.maxTotalSec, `voice[${i}].durationSec`)
      if (v.fadeInSec !== undefined) inRange(v.fadeInSec, 0, 5, `voice[${i}].fadeInSec`)
      if (v.fadeOutSec !== undefined) inRange(v.fadeOutSec, 0, 5, `voice[${i}].fadeOutSec`)
    })
  }
  if (spec.music) {
    assertBasename(spec.music.file, 'music.file')
    mixPoints += validateMusicEdit(spec.music).gainKeyframes?.length ?? 0
  }
  if (mixPoints > MAX_MIX_POINTS) throw new ComposeSpecError(`音量关键帧总数超过 ${MAX_MIX_POINTS} 个`)
  if (spec.loudness) {
    inRange(spec.loudness.targetLufs, -30, -10, 'loudness.targetLufs')
    if (spec.loudness.measured !== undefined) validateLoudnormMeasured(spec.loudness.measured)
  }
}

function buildCompose(spec: ComposeSpec): BuiltCommand {
  validateSpec(spec)
  const { width: W, height: H, fps } = spec
  const argv = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y']
  const graph: string[] = []
  let input = 0

  // video inputs: one per clip (-an avoids demuxing/buffering unused audio streams on video inputs)
  const clipLabels: string[] = []
  const durations: number[] = []
  for (const c of spec.clips) {
    argv.push('-an', '-t', num(c.outSec), '-i', inPath(c.file))
    const d = c.outSec - c.inSec
    durations.push(d)
    const l = `v${input}`
    graph.push(
      `[${input}:v:0]trim=start=${num(c.inSec)}:end=${num(c.outSec)},setpts=PTS-STARTPTS,` +
        `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,` +
        `setsar=1,fps=${fps},format=yuv420p[${l}]`,
    )
    clipLabels.push(l)
    input += 1
  }

  let video: string
  let totalSec = durations.reduce((a, b) => a + b, 0)
  const defaultSeam: 'cut' | 'fade' = spec.transitions?.kind ?? 'cut'
  const seams: Array<'cut' | 'fade'> = spec.clips.slice(1).map((c) => c.seam ?? defaultSeam)
  const hasFade = clipLabels.length > 1 && seams.some((s) => s === 'fade')
  const clipStartSec: number[] = [0]
  if (!hasFade) {
    graph.push(
      `${clipLabels.map((l) => `[${l}]`).join('')}concat=n=${clipLabels.length}:v=1:a=0[vcat]`,
    )
    let cursor = 0
    for (let i = 1; i < durations.length; i++) {
      cursor += durations[i - 1]!
      clipStartSec.push(cursor)
    }
    video = 'vcat'
  } else {
    const dur = Math.min(spec.transitions?.durSec ?? 0.4, ...durations.map((d) => d / 2))
    let prev = clipLabels[0]!
    let curLen = durations[0]!
    for (let i = 1; i < clipLabels.length; i++) {
      const out = i === clipLabels.length - 1 ? 'vcat' : `x${i}`
      if (seams[i - 1] === 'fade') {
        const offset = curLen - dur
        graph.push(
          `[${prev}][${clipLabels[i]}]xfade=transition=fade:duration=${num(dur)}:offset=${num(offset)}[${out}]`,
        )
        clipStartSec.push(offset)
        curLen = offset + durations[i]!
        totalSec -= dur
      } else {
        // concat outputs AVTB (1/1000000) & clears frame_rate; re-pin fps so later xfade matches timebase.
        graph.push(`[${prev}][${clipLabels[i]}]concat=n=2:v=1:a=0,fps=${fps}[${out}]`)
        clipStartSec.push(curLen)
        curLen += durations[i]!
      }
      prev = out
    }
    video = 'vcat'
  }
  const grade = GRADES[spec.grade ?? 'none']
  if (grade) {
    graph.push(`[${video}]${grade}[vg]`)
    video = 'vg'
  }
  if (spec.subtitles?.burn) {
    graph.push(
      `[${video}]subtitles=filename=${inPath(spec.subtitles.file)}:fontsdir=/usr/share/fonts[vs]`,
    )
    video = 'vs'
  }

  // audio
  const voiceLabels: string[] = []
  const beds: Bed[] = []
  for (const [i, v] of (spec.voice ?? []).entries()) {
    const mix = checkedMix(v)
    if (v.file.endsWith('.mp4')) argv.push('-vn')
    argv.push('-t', String(LIMITS.maxTotalSec), '-i', inPath(v.file))
    const delayMs = Math.round(v.startSec * 1000)
    const parts: string[] = []
    if (v.inSec !== undefined || v.outSec !== undefined) {
      const trimArgs: string[] = []
      if (v.inSec !== undefined) trimArgs.push(`start=${num(v.inSec)}`)
      if (v.outSec !== undefined) trimArgs.push(`end=${num(v.outSec)}`)
      parts.push(`atrim=${trimArgs.join(':')}`, 'asetpts=PTS-STARTPTS')
    }
    parts.push('aresample=48000')
    if (v.tempo) parts.push(`atempo=${num(v.tempo, 4)}`)
    parts.push(`volume=${num(v.gainDb ?? 0, 2)}dB${mixFilters(mix)}`)
    if (v.fadeInSec !== undefined && v.fadeInSec > 0) {
      parts.push(`afade=t=in:st=0:d=${num(v.fadeInSec)}`)
    }
    if (v.fadeOutSec !== undefined && v.fadeOutSec > 0) {
      const rawEnd = v.outSec ?? v.durationSec
      const rawEffDur = rawEnd !== undefined ? rawEnd - (v.inSec ?? 0) : undefined
      const effDur = rawEffDur !== undefined && v.tempo ? rawEffDur / v.tempo : rawEffDur
      if (effDur !== undefined && effDur > 0) {
        parts.push(
          `afade=t=out:st=${num(Math.max(0, effDur - v.fadeOutSec))}:d=${num(v.fadeOutSec)}`,
        )
      }
    }
    parts.push(`adelay=${delayMs}|${delayMs}`)
    graph.push(`[${input}:a:0]${parts.join(',')}[a${i}]`)
    if (v.bed) beds.push({ label: `a${i}`, duckDb: mix.duckDb, duck: mix.duck })
    else voiceLabels.push(`a${i}`)
    input += 1
  }
  let voiceBus: string | null = null
  if (voiceLabels.length > 0) {
    // Bound apad to exact film duration so FFmpeg 5.x never pumps unbounded silence frames into
    // sidechaincompress / nested amix queues and triggers 2GB cgroup OOM (OCV5-1606).
    graph.push(
      `${voiceLabels.map((l) => `[${l}]`).join('')}amix=inputs=${voiceLabels.length}:normalize=0:dropout_transition=0,` +
        `apad=whole_dur=${num(totalSec)},atrim=end=${num(totalSec)}[vox]`,
    )
    voiceBus = 'vox'
  }
  if (spec.music) {
    if (spec.music.file.endsWith('.mp4')) argv.push('-vn')
    argv.push('-t', String(LIMITS.maxTotalSec), '-i', inPath(spec.music.file))
    const m = validateMusicEdit(spec.music)
    graph.push(...musicPlacement(input, m, totalSec))
    input += 1
    beds.push({ label: 'mus', duckDb: m.duckDb ?? 12, duck: m.duck })
  }
  let audio = mixBeds(graph, voiceBus, beds, num(totalSec))
  const clipAudioLabels: string[] = []
  if (spec.clipAudioGainDb !== undefined) {
    const gainDb = num(spec.clipAudioGainDb, 2)
    for (let i = 0; i < spec.clips.length; i++) {
      const c = spec.clips[i]!
      if (!c.hasAudio) continue
      // Open a dedicated audio-only (-vn) input so amix/adelay never forces the video demuxer
      // to buffer uncompressed 1080p frames while xfade consumes later video streams (OCV5-1606).
      argv.push('-vn', '-t', num(c.outSec), '-i', inPath(c.file))
      const audioInput = input
      input += 1
      const d = durations[i]!
      const fadeOutSt = Math.max(0, d - 0.05)
      const startMs = Math.round((clipStartSec[i] ?? 0) * 1000)
      const label = `ca${clipAudioLabels.length}`
      graph.push(
        `[${audioInput}:a:0]atrim=start=${num(c.inSec)}:end=${num(c.outSec)},asetpts=PTS-STARTPTS,` +
          `aresample=48000,afade=t=in:st=0:d=0.05,afade=t=out:st=${num(fadeOutSt)}:d=0.05,` +
          `volume=${gainDb}dB,adelay=${startMs}|${startMs}[${label}]`,
      )
      clipAudioLabels.push(label)
    }
  }
  if (clipAudioLabels.length > 0) {
    graph.push(
      `${clipAudioLabels.map((l) => `[${l}]`).join('')}amix=inputs=${clipAudioLabels.length}:normalize=0:dropout_transition=0,` +
        `apad=whole_dur=${num(totalSec)},atrim=end=${num(totalSec)}[clipamb]`,
    )
    if (audio) {
      // [clipamb] is guaranteed finite with exact length totalSec; placing it first with
      // duration=first prevents unbounded apad chains while preserving full length if music is shorter.
      graph.push(`[clipamb][${audio}]amix=inputs=2:normalize=0:duration=first[afull]`)
      audio = 'afull'
    } else {
      audio = 'clipamb'
    }
  }
  if (audio) {
    // The output format is pinned: ffmpeg rebuilds the graph when a later input's first frame
    // arrives, and by then the AAC encoder is open with the first build's layout. Left to
    // negotiation, mono 32 kHz narration made that rebuild fail ("Cannot select channel layout
    // ... format_out", INC-20261027-STUDIO-COMPOSE-CHANNEL-LAYOUT).
    graph.push(
      `[${audio}]atrim=end=${num(totalSec)},${loudnormFilter(spec.loudness)},aresample=48000,` +
        `aformat=${AUDIO_OUT_FORMAT}[aout]`,
    )
    audio = 'aout'
  }

  argv.push('-filter_complex', graph.join(';'), '-map', `[${video}]`)
  if (audio) argv.push('-map', `[${audio}]`, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-shortest')
  else argv.push('-an')
  argv.push(
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(fps),
    '-t',
    num(totalSec),
    '-fs',
    String(OUTPUT_CAP.final),
    '-movflags',
    '+faststart',
    outPath('final.mp4'),
  )
  // Soft subtitles (burn=false) are delivered as an .srt written by node (ass.ts toSrt), not muxed.
  return {
    argv,
    timeoutMs: composeTimeoutMs(totalSec, W, H, spec.clips.length),
    outputs: ['final.mp4'],
    maxOutputBytes: OUTPUT_CAP.final,
    perFileCapBytes: OUTPUT_CAP.final,
  }
}

/** Peaks from 8 kHz s16le mono PCM: max |sample| per bucket, normalised to 0..1. */
export function peaksFromPcm(pcm: Buffer, buckets: number): number[] {
  const n = Math.max(1, Math.min(4000, Math.trunc(buckets)))
  const samples = Math.floor(pcm.length / 2)
  const out = new Array<number>(n).fill(0)
  if (samples === 0) return out
  const per = samples / n
  for (let b = 0; b < n; b++) {
    const start = Math.floor(b * per)
    const end = Math.max(start + 1, Math.floor((b + 1) * per))
    let peak = 0
    for (let s = start; s < end && s < samples; s++) {
      const v = Math.abs(pcm.readInt16LE(s * 2))
      if (v > peak) peak = v
    }
    out[b] = Math.round((peak / 32768) * 1000) / 1000
  }
  return out
}
