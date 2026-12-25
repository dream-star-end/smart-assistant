import { z } from 'zod'

const id = z.string().uuid()
const prompt = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine((v) => !v.includes('\0'))
export const voices = [
  'Kore',
  'Puck',
  'Charon',
  'Aoede',
  'Fenrir',
  'Leda',
  'Orus',
  'Zephyr',
  'Erinome',
] as const
const voice = z.enum(voices)
const openaiVoice = z.enum(['alloy', 'coral', 'nova', 'onyx', 'sage', 'marin', 'cedar'])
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
        voice: z.enum(['zh-CN-XiaoxiaoNeural', 'zh-CN-YunxiNeural', 'en-US-JennyNeural']),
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
export function parseTranscript(text: string, total: number): Cue[] {
  if (!Number.isFinite(total) || total <= 0 || !text.trim() || text.length > 16000)
    throw new Error('invalid transcript')
  const points = [...text.matchAll(/\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,](\d{1,3}))?\]/g)]
  const cues: Cue[] = []
  for (let n = 0; n < points.length; n++) {
    const m = points[n]!
    const at =
      Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(`0.${m[4] ?? 0}`)
    const line = text.slice(m.index! + m[0].length, points[n + 1]?.index).trim()
    if (!line || at >= total) continue
    const last = cues.at(-1)
    if (last && at <= last.startSec) {
      last.text += ` ${line}`
      continue
    }
    if (last) last.endSec = at
    cues.push({ startSec: at, endSec: total, text: line })
  }
  if (!cues.length && !points.length) cues.push({ startSec: 0, endSec: total, text: text.trim() })
  if (!cues.length || cues.length > 240 || cues.some((c) => c.text.length > 500))
    throw new Error('invalid transcript')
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
