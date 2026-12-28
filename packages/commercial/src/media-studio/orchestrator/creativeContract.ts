import { z } from 'zod'
import {
  EDGE_TTS_VOICES,
  GEMINI_TTS_VOICES,
  OPENAI_TTS_VOICES,
} from '../voices/catalog.js'

const id = z.string().uuid()
const prompt = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((v) => !v.includes('\0'))
export const voices = GEMINI_TTS_VOICES
export const openaiVoices = OPENAI_TTS_VOICES
export const edgeVoices = EDGE_TTS_VOICES
const voice = z.enum(voices)
const openaiVoice = z.enum(openaiVoices)
const edgeVoice = z.enum(edgeVoices)
const narration = z
  .string()
  .trim()
  .min(1)
  .max(3200)
  .refine((v) => !v.includes('\0'))
const style = z.string().trim().max(120).optional()
const seconds = z.number().int().min(1).max(15)
const base = { shotId: id.optional() }
const soundVoice = z.enum(['auto', 'female', 'male'])
const soundSeconds = z.number().int().min(1).max(60).optional()
export const creativeJob = z
  .discriminatedUnion('kind', [
    z
      .object({
        ...base,
        kind: z.literal('voice'),
        prompt: narration,
        channel: z.enum(['openai', 'sound']).optional(),
        voice: z.union([voice, openaiVoice, soundVoice]),
        seconds: soundSeconds,
        style,
      })
      .strict(),
    z
      .object({
        ...base,
        kind: z.literal('edge'),
        prompt,
        voice: edgeVoice,
      })
      .strict(),
    z
      .object({ ...base, kind: z.literal('dialogue'), prompt, voice, voice2: voice, style })
      .strict(),
    z
      .object({
        ...base,
        kind: z.literal('music'),
        channel: z.enum(['flow-music', 'api', 'sound']).optional(),
        seconds: soundSeconds,
        prompt,
        instrumental: z.boolean(),
        lyrics: prompt.optional(),
        bpm: z.number().int().min(40).max(220).optional(),
      })
      .strict(),
    z
      .object({
        ...base,
        kind: z.literal('ambient'),
        channel: z.literal('sound').optional(),
        sound: z.enum(['rain', 'wind', 'sea', 'chime', 'impact']),
        seconds,
      })
      .strict(),
    z
      .object({
        ...base,
        kind: z.literal('sfx'),
        channel: z.literal('sound').optional(),
        prompt: prompt.refine((t) => t.length <= 400),
        seconds,
      })
      .strict(),
    z.object({ ...base, kind: z.literal('captions'), sourceId: id }).strict(),
    z
      .object({ ...base, kind: z.literal('upscale'), sourceId: id, scale: z.enum(['1080p', '4k']) })
      .strict(),
  ])
  .superRefine((job, ctx) => {
    if (job.kind === 'music' || job.kind === 'voice') {
      if (job.channel !== 'sound' && job.seconds !== undefined)
        ctx.addIssue({ code: 'custom', message: 'Duration requires Sound' })
      if (job.channel === 'sound' && job.kind === 'music' && !job.instrumental)
        ctx.addIssue({ code: 'custom', message: 'Sound supports instrumental music only' })
      if (job.channel === 'sound' && job.kind === 'voice' && job.prompt.length > 600)
        ctx.addIssue({ code: 'custom', message: 'Split long narration into separate Sound clips' })
    }
    if (job.kind === 'voice' && (
      (job.channel === 'openai') !== openaiVoice.safeParse(job.voice).success ||
      (job.channel === 'sound') !== soundVoice.safeParse(job.voice).success
    ))
      ctx.addIssue({ code: 'custom', message: 'Voice and provider must match' })
    if (
      job.kind === 'dialogue' &&
      (job.voice === job.voice2 ||
        !/^A:/m.test(job.prompt) ||
        !/^B:/m.test(job.prompt) ||
        job.prompt
          .split(/\n(?=[AB]:)/)
          .some((line) => !/^[AB]:/.test(line) || !line.slice(2).trim()))
    )
      ctx.addIssue({ code: 'custom', message: 'Use A: and B: with distinct voices' })
    if (job.kind === 'music' && job.instrumental && job.lyrics)
      ctx.addIssue({ code: 'custom', message: 'Instrumental music has no lyrics' })
  })
export type CreativeJob = z.infer<typeof creativeJob>
export type SoundJob = Extract<CreativeJob, { kind: 'sfx' | 'voice' | 'music' | 'ambient' }> & { channel: 'sound' }
export function isSoundJob(job: { kind: string }): job is SoundJob {
  return 'channel' in job && job.channel === 'sound'
}
export function googleJob(job: { kind: string }): boolean {
  return !isSoundJob(job) && ['music', 'voice', 'dialogue'].includes(job.kind)
}
export const creativeRequest = z
  .object({
    requestId: id,
    job: creativeJob,
    sharedAudio: z.literal(true).optional(),
    confirmed: z.literal(true),
  })
  .strict()
export const placeRequest = z
  .object({
    assetId: id,
    shotId: id.optional(),
    remove: z.boolean().optional(),
    offsetSec: z.number().min(0).max(60).default(0),
    gainDb: z.number().min(-30).max(0).default(0),
  })
  .strict()
export const creativeProviders = {
  voice: 'Gemini TTS',
  edge: 'Edge TTS',
  dialogue: 'Gemini TTS',
  music: 'Lyria',
  sfx: 'ElevenLabs',
  ambient: '本地音效',
  captions: 'Gemini STT',
  upscale: 'Google Flow',
} as const
export function providerFor(j: CreativeJob) {
  if (isSoundJob(j)) return 'OpenAI Sound'
  if (j.kind === 'voice' && j.channel === 'openai') return 'OpenAI TTS'
  return j.kind === 'music' && j.channel === 'flow-music' ? 'Flow Music' : creativeProviders[j.kind]
}
export function jobTitle(j: CreativeJob) {
  if (j.kind === 'ambient')
    return `${{ rain: '雨声', wind: '风声', sea: '海浪', chime: '提示音', impact: '撞击声' }[j.sound]} · ${j.seconds} 秒`
  if (j.kind === 'upscale') return `超分 · ${j.scale.toUpperCase()}`
  if (j.kind === 'captions') return '识别字幕'
  return Array.from(j.prompt).slice(0, 78).join('')
}
export interface Cue {
  startSec: number
  endSec: number
  text: string
}

const TRANSCRIPT_CLAUSE_CHARS = 18
const TRANSCRIPT_MERGED_CHARS = 26
const TRANSCRIPT_MIN_CUE_SEC = 0.55
const TRANSCRIPT_CAP_MERGED_CHARS = 180
const TRANSCRIPT_MAX_CUES = 240
const TRANSCRIPT_MAX_CUE_LEN = 200

function cleanCueLine(raw: string): string {
  return raw
    .replace(/```[^\n]*/g, '')
    .replace(
      /([\p{Script=Han}，。！？；、：”’」』）》])\s*\n+\s*(?=[\p{Script=Han}“‘「『（《])/gu,
      '$1',
    )
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function splitTranscriptClauses(text: string): string[] {
  const boundary = /(?:[，。！？；、!?;]+|(?:(?<!\d)[.,]|(?<=\d)[.,](?!\d))+)[”’」』）》"']*\s*/gu
  const parts: string[] = []
  let start = 0
  for (const m of text.matchAll(boundary)) {
    const end = m.index! + m[0].length
    if (parts.length === 0 && start === m.index!) continue
    parts.push(text.slice(start, end))
    start = end
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts.length ? parts : [text]
}

function splitLongTranscriptRun(segment: string, limit: number): string[] {
  if ([...segment.trim()].length <= limit) return [segment]
  const rawAtoms = segment.match(
    /[A-Za-z0-9]+(?:[._'-][A-Za-z0-9]+)*\s*|[^\sA-Za-z0-9]\s*|\s+/gu,
  ) ?? [...segment]
  const atoms: string[] = []
  for (const a of rawAtoms) {
    if ([...a].length <= limit) atoms.push(a)
    else atoms.push(...[...a])
  }
  let remLen = atoms.reduce((sum, a) => sum + [...a].length, 0)
  const out: string[] = []
  let cur = ''
  let curLen = 0
  for (const a of atoms) {
    const aLen = [...a].length
    const remGroups = Math.max(1, Math.ceil((remLen + curLen) / limit))
    const ideal = Math.min(limit, Math.ceil((remLen + curLen) / remGroups))
    if (curLen > 0 && curLen + aLen > limit) {
      out.push(cur)
      cur = a
      curLen = aLen
    } else if (curLen >= ideal && curLen + aLen > ideal && remLen <= (remGroups - 1) * limit) {
      out.push(cur)
      cur = a
      curLen = aLen
    } else {
      cur += a
      curLen += aLen
    }
    remLen -= aLen
  }
  if (cur) out.push(cur)
  return out
}

function segmentWeight(s: string): number {
  return Math.max(1, [...s.replace(/\s+/g, '')].length)
}

function segmentContentLen(s: string): number {
  return [...s.replace(/[，。！？；、,.!?;”’」』）》"'\s]/gu, '')].length
}

function joinSegments(left: string, right: string): string {
  if (!left) return right
  if (!right) return left
  const needsSpace = /[A-Za-z0-9,.!?;:'"]$/.test(left) && /^[A-Za-z0-9]/.test(right)
  return needsSpace ? `${left} ${right}` : `${left}${right}`
}

function expandTranscriptCue(cue: Cue): Cue[] {
  const span = cue.endSec - cue.startSec
  const clauses = splitTranscriptClauses(cue.text)
  if (clauses.length <= 1 && [...cue.text].length <= TRANSCRIPT_CLAUSE_CHARS) return [cue]

  const segments = clauses
    .flatMap((c) => splitLongTranscriptRun(c, TRANSCRIPT_CLAUSE_CHARS))
    .map((s) => s.trim())
    .filter(Boolean)
  if (segments.length <= 1) return [cue]

  while (segments.length > 1) {
    const totalW = segments.reduce((sum, s) => sum + segmentWeight(s), 0)
    let pick = -1
    let pickDur = Number.POSITIVE_INFINITY
    let pickTarget = -1
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!
      const dur = (span * segmentWeight(seg)) / totalW
      const tinyWord = segmentContentLen(seg) < 2
      if (dur >= TRANSCRIPT_MIN_CUE_SEC && !tinyWord) continue
      const maxLen = dur < TRANSCRIPT_MIN_CUE_SEC ? TRANSCRIPT_MERGED_CHARS : 22
      const leftMerged = i > 0 ? joinSegments(segments[i - 1]!, seg) : ''
      const rightMerged = i + 1 < segments.length ? joinSegments(seg, segments[i + 1]!) : ''
      const leftOk = i > 0 && leftMerged.length <= maxLen && [...leftMerged].length <= maxLen
      const rightOk =
        i + 1 < segments.length &&
        rightMerged.length <= maxLen &&
        [...rightMerged].length <= maxLen
      if (!leftOk && !rightOk) continue
      let target: number
      if (leftOk && rightOk) {
        target = segmentWeight(segments[i - 1]!) <= segmentWeight(segments[i + 1]!) ? i - 1 : i + 1
      } else {
        target = leftOk ? i - 1 : i + 1
      }
      if (dur < pickDur) {
        pick = i
        pickDur = dur
        pickTarget = target
      }
    }
    if (pick === -1) break
    if (pickTarget < pick) {
      segments[pickTarget] = joinSegments(segments[pickTarget]!, segments[pick]!)
      segments.splice(pick, 1)
    } else {
      segments[pick] = joinSegments(segments[pick]!, segments[pickTarget]!)
      segments.splice(pickTarget, 1)
    }
  }

  if (segments.length <= 1) {
    return [{ startSec: cue.startSec, endSec: cue.endSec, text: segments[0] ?? cue.text }]
  }
  let cursor = cue.startSec
  const finalW = segments.reduce((sum, s) => sum + segmentWeight(s), 0)
  return segments.map((seg, i) => {
    const startSec = cursor
    cursor = i === segments.length - 1 ? cue.endSec : cursor + (span * segmentWeight(seg)) / finalW
    return { startSec, endSec: cursor, text: seg }
  })
}

export function parseTranscript(text: string, total: number): Cue[] {
  if (!Number.isFinite(total) || total <= 0 || !text.trim() || text.length > 16000)
    throw new Error('invalid transcript')
  const stripped = text
    .replace(/^\s*```[^\n]*\n?/gm, '')
    .replace(/\n?\s*```\s*$/g, '')
    .trim()
  if (!stripped) throw new Error('invalid transcript')

  const points = [...stripped.matchAll(/\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\]/g)]
  const rawCues: Cue[] = []
  for (let n = 0; n < points.length; n++) {
    const m = points[n]!
    const at =
      Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(`0.${m[4] ?? 0}`)
    const line = cleanCueLine(stripped.slice(m.index! + m[0].length, points[n + 1]?.index))
    if (!line || at >= total) continue
    const last = rawCues.at(-1)
    if (last && at <= last.startSec) {
      last.text = joinSegments(last.text, line)
      continue
    }
    if (last) last.endSec = at
    rawCues.push({ startSec: at, endSec: total, text: line })
  }
  if (!rawCues.length && !points.length) {
    const single = cleanCueLine(stripped)
    if (single) rawCues.push({ startSec: 0, endSec: total, text: single })
  }
  if (!rawCues.length) throw new Error('invalid transcript')

  const cues = rawCues.flatMap((c) => expandTranscriptCue(c))
  while (cues.length > TRANSCRIPT_MAX_CUES) {
    let bestIdx = -1
    let bestSpan = Number.POSITIVE_INFINITY
    for (let i = 0; i + 1 < cues.length; i++) {
      const merged = joinSegments(cues[i]!.text, cues[i + 1]!.text)
      if (merged.length > TRANSCRIPT_CAP_MERGED_CHARS) continue
      const pairSpan = cues[i + 1]!.endSec - cues[i]!.startSec
      if (pairSpan < bestSpan) {
        bestSpan = pairSpan
        bestIdx = i
      }
    }
    if (bestIdx === -1) break
    cues.splice(bestIdx, 2, {
      startSec: cues[bestIdx]!.startSec,
      endSec: cues[bestIdx + 1]!.endSec,
      text: joinSegments(cues[bestIdx]!.text, cues[bestIdx + 1]!.text),
    })
  }

  if (
    !cues.length ||
    cues.length > TRANSCRIPT_MAX_CUES ||
    cues.some((c) => !c.text || c.text.length > TRANSCRIPT_MAX_CUE_LEN || !(c.endSec > c.startSec))
  ) {
    throw new Error('invalid transcript')
  }
  return cues
}

// One confirmation may contain a small batch. Only the server binds sources and prices.
export const directedFlow = z
  .object({
    kind: z.literal('flow'),
    shotId: id.optional(),
    mode: z.enum(['t2i', 'i2i', 't2v', 'i2v', 'r2v']),
    prompt,
    model: z.enum(['nano3', 'nano-pro', 'nano2', 'imagen4', 'veo-lite', 'omni-1.2-flash']),
    aspect: z.enum(['16:9', '9:16', '1:1', '4:3', '3:4']),
    durationSec: seconds.optional(),
    sourceIds: z.array(id).max(7).default([]),
  })
  .strict()
export const creativePlan = z
  .object({
    jobs: z
      .array(z.union([creativeJob, directedFlow]))
      .min(1)
      .max(3),
  })
  .strict()
export type CreativePlan = z.infer<typeof creativePlan>
export interface CreativeInputs {
  sound?: { voice: boolean }
  audioOnly?: boolean
  sharedAudio?: boolean
  audioReady?: boolean
  openaiReady?: boolean
  apiMusicReady?: boolean
  subscriptionMusic?: boolean
  sharedEdge?: boolean
  sharedAmbient?: boolean
  sharedSfx?: boolean
  labels?: Record<string, string>
  // Read-only canvas facts. These do not grant transcription/upscale capabilities.
  timings?: Record<string, { kind: string; durationMs: number }>
  audio: string[]
  video: string[]
  images: string[]
  sfx: boolean
}
export function describePlan(jobs: CreativePlan['jobs']) {
  return jobs
    .map((j) =>
      j.kind === 'flow'
        ? `Flow · ${j.model} ${j.aspect} ${j.durationSec ? `${j.durationSec}秒` : ''} ${j.prompt.slice(0, 44)}`
        : `${providerFor(j)} · ${jobTitle(j)}${'voice' in j ? ` · ${j.voice}${j.kind === 'dialogue' ? ` + ${j.voice2}` : ''}` : ''}`,
    )
    .join('；')
}
