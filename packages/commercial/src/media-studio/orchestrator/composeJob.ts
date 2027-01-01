// OCV5-591 A2-1c — what one compose run is made of (docs/ocv5-591-a2-1c-compose-plan.md §3): the
// film's timeline from the shots, narration placed in its shots (the same placement as the web
// timeline), subtitle cues, the canvas for the project's aspect and the export format, and the
// project's music with its edit. Pure: the executor fetches the blobs and runs the sandbox.

import { type SubtitleCue, toAss, toSrt } from '../compose/ass.js'
import { type Finish, SCORE_SECONDS, type Score, phrases } from '../compose/finish.js'
import type { ComposeSpec, MusicEdit } from '../compose/spec.js'

export type ExportResolution = '1080p' | '720p' | 'vertical'
export type ExportSubtitles = 'burn' | 'srt' | 'none'
export interface ExportVariant {
  resolution: ExportResolution
  subtitles: ExportSubtitles
}
export const DEFAULT_VARIANT: ExportVariant = { resolution: '1080p', subtitles: 'burn' }

export function variantKey(v: ExportVariant): string {
  return `${v.resolution}-${v.subtitles}`
}

export function parseVariant(raw: unknown): ExportVariant | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const res = r.resolution
  const subs = r.subtitles
  if (res !== '1080p' && res !== '720p' && res !== 'vertical') return null
  if (subs !== 'burn' && subs !== 'srt' && subs !== 'none') return null
  return { resolution: res, subtitles: subs }
}

/** Canvas for the project's aspect and the export format; "竖屏 9:16" is always a 9:16 canvas. */
export function canvasFor(
  aspect: '16:9' | '9:16' | '1:1',
  resolution: ExportResolution,
): { width: ComposeSpec['width']; height: ComposeSpec['height'] } {
  const big = resolution !== '720p'
  const a = resolution === 'vertical' ? '9:16' : aspect
  if (a === '9:16') return big ? { width: 1080, height: 1920 } : { width: 720, height: 1280 }
  if (a === '1:1') return big ? { width: 1080, height: 1080 } : { width: 720, height: 720 }
  return big ? { width: 1920, height: 1080 } : { width: 1280, height: 720 }
}

export interface JobShot {
  id: string
  ordinal: number
  durationSec: number
  videoSha: string
  /** The video take's measured length, when known; a shot never asks for more than it has. */
  videoSec: number | null
}
export interface JobLine {
  id: string
  shotId: string | null
  ordinal: number
  text: string
  audioSha: string
  audioMime: string
  /** The line take's audio length; narration is laid out by it (plan r1 P1). */
  audioSec: number | null
}
export interface JobMusic {
  sha: string
  mime: string
  edit: MusicEdit
  license: Record<string, unknown> | null
}

export interface ComposeJob {
  score?: Score
  finish?: { intro: boolean; score: boolean; adjusted: number; endingSec?: number }
  spec: ComposeSpec
  /** Basename in the sandbox's /work/in → blob sha. */
  files: Record<string, string>
  /** Generated text inputs (subtitles), written next to the blobs. */
  texts: Record<string, string>
  /** A soft-subtitle file to keep next to the film (subtitles: 'srt'). */
  srt: string | null
  expectedSec: number
  /** CC BY material in the cut and its exact attribution (for the credits / d14). */
  credits: Array<{ kind: 'music'; title: string; attributionText: string; license: string }>
}

const EXT: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
  'audio/ogg': 'ogg',
  'audio/flac': 'flac',
}

export class ComposeJobError extends Error {
  constructor(
    message: string,
    /** The shot whose narration does not fit (or has a line of unknown length). */
    readonly shotId: string | null = null,
  ) {
    super(message)
    this.name = 'ComposeJobError'
  }
}

const LEAD_SEC = 0.15
const GAP_SEC = 0.3

export function buildComposeJob(input: {
  finish?: Finish
  aspect: '16:9' | '9:16' | '1:1'
  variant: ExportVariant
  shots: JobShot[]
  lines: JobLine[]
  music: JobMusic | null
  layers?: import('./creativeStudio.js').Layer[]
}): ComposeJob {
  const shots = [...input.shots].sort((a, b) => a.ordinal - b.ordinal)
  if (shots.length === 0) throw new ComposeJobError('no shots to compose')
  const files: Record<string, string> = {}
  const texts: Record<string, string> = {}
  const clips: ComposeSpec['clips'] = []
  const span = new Map<string, { start: number; end: number }>()
  let t = 0
  for (const [i, s] of shots.entries()) {
    const len = Math.max(0.5, Math.min(s.durationSec, s.videoSec ?? s.durationSec))
    const name = `v${i}.mp4`
    files[name] = s.videoSha
    clips.push({ file: name, inSec: 0, outSec: round2(len) })
    span.set(s.id, { start: t, end: t + len })
    t += len
  }
  const total = round2(t)
  const target = input.finish?.strictTargetSec
  if (target !== undefined && Math.abs(total - target) > 1 / 24) {
    throw new ComposeJobError(`成片将为 ${total} 秒，不满足锁定的 ${target} 秒。请调整有余量的镜头或改用更长版本，片尾不动。`)
  }

  // Narration: each shot's lines one after another by their real length (plan r1 P1): the first
  // Keep natural timing unless a small overrun fits pitch-preserving time compression.
  // Leave 50ms of end margin for codec rounding. Never truncate words or move the next shot.
  const voice: NonNullable<ComposeSpec['voice']> = []
  let cues: SubtitleCue[] = []
  const byShot = new Map<string, JobLine[]>()
  for (const l of (input.finish?.noVoice || input.finish?.silent ? [] : [...input.lines]).sort((a, b) => a.ordinal - b.ordinal)) {
    if (!l.shotId || !span.has(l.shotId)) continue
    byShot.set(l.shotId, [...(byShot.get(l.shotId) ?? []), l])
  }
  let n = 0
  for (const [shotIndex, s] of shots.entries()) {
    const group = byShot.get(s.id)
    if (!group) continue
    const sp = span.get(s.id)!
    const speech = group.reduce((sum, line) => sum + (line.audioSec ?? 0), 0)
    const room = sp.end - sp.start - LEAD_SEC - GAP_SEC * (group.length - 1)
    const ratio =
      speech > room && room > 0.05 ? Math.ceil((speech / (room - 0.05)) * 10000) / 10000 : 1
    const tempo = ratio <= 1.12 ? ratio : 1
    let at = sp.start + LEAD_SEC
    for (const l of group) {
      if (l.audioSec === null || !Number.isFinite(l.audioSec) || !(l.audioSec > 0))
        throw new ComposeJobError(`#${shotIndex + 1} 有一句台词的时长未知，需要重新配音`, s.id)
      const start = round2(at)
      const end = round2(at + l.audioSec / tempo)
      if (end > sp.end + 0.01) {
        const need = round2(
          group.reduce((t, x) => t + (x.audioSec ?? 0), 0) +
            LEAD_SEC +
            GAP_SEC * (group.length - 1),
        )
        throw new ComposeJobError(
          `#${shotIndex + 1} 的台词总长 ${need} 秒，超过镜头 ${round2(sp.end - sp.start)} 秒，需要改短或拆镜头`,
          s.id,
        )
      }
      const name = `l${n}.${EXT[l.audioMime] ?? 'mp3'}`
      files[name] = l.audioSha
      voice.push({ file: name, startSec: start, ...(tempo > 1 ? { tempo } : {}) })
      if (l.text.trim()) cues.push({ startSec: start, endSec: end, text: l.text })
      at += l.audioSec / tempo + GAP_SEC
      n += 1
    }
  }

  if (input.finish && !input.finish.plain) {
    const short = cues.flatMap((c) =>
      phrases(c, input.variant.resolution === 'vertical' || input.aspect === '9:16' ? 10 : 15),
    )
    const manual = (input.layers ?? []).reduce((n, l) => n + (l.cues?.length ?? 0), 0)
    if (short.length + manual <= 400) cues = short
  }
  // New tracks mix independently of dialogue. Positions stay relative to the shot after reordering.
  for (const [idx, l] of (input.layers ?? []).entries()) {
    const bounds = span.get(l.shotId)
    if (!bounds) continue
    const start = round2(bounds.start + l.offsetSec)
    if (start >= total) continue
    if (l.kind === 'captions') {
      for (const c of l.cues ?? []) {
        const a = round2(start + c.startSec)
        const b = round2(Math.min(total, start + c.endSec))
        if (b > a) cues.push({ startSec: a, endSec: b, text: c.text })
      }
      continue
    }
    if (input.finish?.silent ||
        (input.finish?.noMusic && l.kind === 'music') ||
        (input.finish?.noVoice && (l.kind === 'voice' || l.kind === 'dialogue' || l.kind === 'edge'))) continue
    if (!l.sha || !EXT[l.mime]) throw new ComposeJobError('创作音轨不可用', l.shotId)
    const file = `layer${idx}.${EXT[l.mime]}`
    files[file] = l.sha
    voice.push({ file, startSec: start, gainDb: l.gainDb })
  }
  cues.sort((a, b) => a.startSec - b.startSec)
  const { width, height } = canvasFor(input.aspect, input.variant.resolution)
  let subtitles: ComposeSpec['subtitles']
  let srt: string | null = null
  // Explicit end titles are independent of dialogue subtitles. Keep old
  // optional intros off clean and sidecar exports.
  const endingSec = input.finish?.endingSec
  const burn = input.variant.subtitles === 'burn'
  const title = burn || endingSec ? input.finish?.title : undefined
  if ((burn && cues.length) || title) {
    const duration = Math.min(total, endingSec ?? 2.8)
    texts['subs.ass'] = toAss(burn ? cues : [], width, height,
      input.finish && (!input.finish.plain || title) ? { title, duration, startSec: endingSec ? total - duration : 0 } : undefined)
    subtitles = { file: 'subs.ass', burn: true }
  }
  if (cues.length && input.variant.subtitles === 'srt') srt = toSrt(cues)

  let music: ComposeSpec['music']
  const credits: ComposeJob['credits'] = []
  if (input.music && !input.finish?.noMusic && !input.finish?.silent) {
    const name = `m.${EXT[input.music.mime] ?? 'mp3'}`
    files[name] = input.music.sha
    music = { file: name, ...input.music.edit }
    const lic = input.music.license
    if (lic && lic.attributionRequired === true && typeof lic.attributionText === 'string') {
      credits.push({
        kind: 'music',
        title: typeof lic.title === 'string' ? lic.title : '',
        attributionText: lic.attributionText,
        license: typeof lic.license === 'string' ? lic.license : '',
      })
    }
  }

  const score = music || input.finish?.silent || input.finish?.noMusic ? undefined : input.finish?.score
  if (score)
    music = {
      file: 'score.wav',
      gainDb: -11,
      duckDb: 14,
      fadeInSec: 0.55,
      fadeOutSec: 1.4,
      outSec: SCORE_SECONDS,
      loop: { crossfadeSec: 0.38 },
    }
  const adjusted = voice.filter((v) => v.tempo).length
  const finish =
    input.finish || adjusted
      ? { intro: Boolean(title && !endingSec), score: Boolean(score), adjusted, ...(title && endingSec ? { endingSec } : {}) }
      : undefined
  const spec: ComposeSpec = {
    width,
    height,
    fps: 24,
    clips,
    transitions: { kind: 'cut' },
    ...(subtitles ? { subtitles } : {}),
    ...(voice.length ? { voice } : {}),
    ...(music ? { music } : {}),
    loudness: { targetLufs: -16 },
  }
  return {
    spec,
    files,
    texts,
    srt,
    expectedSec: total,
    credits,
    ...(score ? { score } : {}),
    ...(finish ? { finish } : {}),
  }
}

/** Final QA from the sandbox's ffprobe JSON (plan §3.6). */
export function finalQa(
  probe: unknown,
  expectedSec: number,
  policy?: { targetSec?: number; requireAudio?: boolean },
): {
  durationSec: number | null
  expectedSec: number
  hasVideo: boolean
  hasAudio: boolean
  passed: boolean
} {
  const p = (probe ?? {}) as {
    format?: { duration?: unknown }
    streams?: Array<{ codec_type?: unknown }>
  }
  const d = Number(p.format?.duration)
  const durationSec = Number.isFinite(d) ? round2(d) : null
  const streams = Array.isArray(p.streams) ? p.streams : []
  const hasVideo = streams.some((s) => s.codec_type === 'video')
  const hasAudio = streams.some((s) => s.codec_type === 'audio')
  const passed = hasVideo && durationSec !== null && Math.abs(durationSec - expectedSec) <= 0.5 &&
    (policy?.targetSec === undefined || Math.abs(durationSec - policy.targetSec) <= 1 / 24) &&
    (!policy?.requireAudio || hasAudio)
  return { durationSec, expectedSec, hasVideo, hasAudio, passed }
}

function round2(v: number): number {
  return Math.round(v * 100) / 100
}
