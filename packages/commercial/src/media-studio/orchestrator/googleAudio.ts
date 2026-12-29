// One confirmed job -> one pinned route. No automatic fallback on failure.
import type { MusicInput } from '../../flow/music.js'
import type { PoolClient } from 'pg'
import { joinSpeech, speechParts, waveSamples } from './speech.js'
import { STUDIO_GOOGLE_AUDIO_MODELS, STUDIO_OPENAI_SPEECH_MODEL } from '../../platformDefaults.js'
import { HttpError } from '../../http/util.js'
import { type CreativeJob, creativeJob, googleJob } from './creativeContract.js'
import {
  type CreativeOutput,
  type CreativeRunner,
  audioOutput,
  edgeSpeech,
  localSound,
  pcmWave,
} from './creativeRunner.js'

// Legacy Lyria only. Speech uses dedicated TTS pools or borrowed platform API-key pools.
export const AUDIO_POOL = 'google-audio'
type Audio = Extract<CreativeJob, { kind: 'music' | 'voice' | 'dialogue' }>
type Route = 'music' | 'gemini' | 'openai'

export class CreativeProviderError extends Error {
  readonly route: Route
  readonly reason: 'http' | 'format' | 'timeout' | 'network'
  readonly upstreamStatus?: number

  constructor(opts: {
    route: Route
    reason: 'http' | 'format' | 'timeout' | 'network'
    upstreamStatus?: number
  }) {
    super('CREATIVE_PROVIDER_FAILED')
    this.name = 'CreativeProviderError'
    this.route = opts.route
    this.reason = opts.reason
    if (opts.upstreamStatus !== undefined) this.upstreamStatus = opts.upstreamStatus
  }
}

export interface AudioPool {
  state(route?: Route): 'empty' | 'ready' | 'paused'
  select(uid: string, route?: Route): Promise<{ memberId: string; apiKey: string } | null>
  report(id: string, result: Response | 'network' | 'format'): Promise<void>
}

// Serialize only admission inside the existing enqueue transaction. Count attempts even if
// the project is later deleted or Google times out. A rejected batch rolls back all holds.
export async function reserveAudio(c: PoolClient, uid: string, count = 1) {
  if (!Number.isInteger(count) || count < 1) {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid audio reservation count')
  }
  await c.query("SELECT pg_advisory_xact_lock(hashtext('studio.google-audio'))")
  const {
    rows: [usage],
  } = await c.query<{ mine: number; total: number; pending: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE key=$1)::int AS mine,
      (SELECT count(*)::int FROM studio_tasks WHERE kind IN ('creative','workflow_node') AND status IN ('queued','leased')
       AND payload->>'sharedAudio'='true') AS pending
     FROM rate_limit_events WHERE scope='studio.google-audio' AND created_at>=now()-interval '24 hours'`,
    [uid],
  )
  if (!usage) throw new HttpError(500, 'INTERNAL_ERROR', 'audio queue state unavailable')
  if (usage.pending >= 24) throw new HttpError(429, 'STUDIO_AUDIO_BUSY', 'audio queue full')
  await c.query(
    "INSERT INTO rate_limit_events(scope,key,blocked) SELECT 'studio.google-audio',$1,false FROM generate_series(1,$2::int)",
    [uid, count],
  )
}

function request(job: Audio) {
  if (job.kind === 'music') {
    const input = [
      job.prompt,
      job.bpm && `Tempo: ${job.bpm} BPM`,
      job.instrumental && 'Instrumental only, no vocals',
      job.lyrics && `Lyrics:\n${job.lyrics}`,
    ]
      .filter(Boolean)
      .join('\n')
    return {
      model: STUDIO_GOOGLE_AUDIO_MODELS.music,
      input,
      store: false,
      response_format: { type: 'audio' },
    }
  }
  const turn = (text: string, speaker?: string) => ({
    type: 'text',
    text,
    ...(speaker || job.style
      ? { annotations: [{ type: 'speech_metadata', speaker, style: job.style || undefined }] }
      : {}),
  })
  const content =
    job.kind === 'voice'
      ? [turn(job.prompt)]
      : job.prompt.split(/\n(?=[AB]:)/).map((line) => {
          const text = line.slice(2).trim()
          if (!/^[AB]:/.test(line) || !text) throw new Error('INVALID_DIALOGUE')
          return turn(text, line[0])
        })
  const speech_config =
    job.kind === 'voice'
      ? [{ voice: job.voice }]
      : {
          speakers: [
            { speaker: 'A', voice: job.voice },
            { speaker: 'B', voice: job.voice2 },
          ],
        }
  return {
    model: STUDIO_GOOGLE_AUDIO_MODELS.speech,
    input: [{ type: 'user_input', content }],
    store: false,
    response_format: { type: 'audio' },
    generation_config: { speech_config },
  }
}

async function readLimited(response: Response, limit: number) {
  const chunks: Uint8Array[] = []
  let n = 0
  const reader = response.body?.getReader()
  if (!reader) throw new Error('EMPTY')
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    n += value.length
    if (n > limit) {
      await reader.cancel()
      throw new Error('SIZE')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks)
}
async function decode(response: Response): Promise<{ bytes: Buffer; rawPcm: boolean }> {
  const data = JSON.parse((await readLimited(response, 46 * 1024 * 1024)).toString('utf8')) as {
    status?: string
    steps?: { type: string; content?: { type: string; data?: string; mime_type?: string }[] }[]
    outputs?: { type: string; data?: string; mime_type?: string }[]
  }
  if (data.status && data.status !== 'completed') throw new Error('INCOMPLETE')
  const fromSteps = Array.isArray(data.steps)
    ? data.steps
        .flatMap((step) => (step.type === 'model_output' ? (step.content ?? []) : []))
        .filter((part) => part.type === 'audio')
    : []
  const items =
    fromSteps.length > 0
      ? fromSteps
      : Array.isArray(data.outputs)
        ? data.outputs.filter((part) => part.type === 'audio')
        : []
  if (items.length !== 1 || !items[0]?.data) throw new Error('FORMAT')
  const bytes = Buffer.from(items[0].data, 'base64')
  if (bytes.length > 32 * 1024 * 1024) throw new Error('SIZE')
  const mime = (items[0].mime_type ?? '').toLowerCase()
  const isRiff = bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF'
  const rawPcm = !isRiff && /^audio\/(?:pcm|l16)/i.test(mime)
  return { bytes, rawPcm }
}

export interface SubscriptionAudio {
  // undefined = no managed pool, false = configured but not ready
  ready(): boolean | undefined
  music(uid: string, input: MusicInput, signal: AbortSignal): Promise<Buffer>
  upscaleReady?(): boolean
  upscale?(
    uid: string,
    flowJob: string,
    scale: '1080p' | '4k',
    signal: AbortSignal,
  ): Promise<{ bytes: Buffer; mime: string; durationMs?: number }>
}
export interface SharedCreativeOptions {
  /** Allow non-owner users to synthesize local PCM ambient audio (zero upstream cost, no gcli). */
  sharedAmbient?: boolean
  /** Allow non-owner users to run ElevenLabs SFX when configured (no gcli). */
  sharedSfx?: boolean
  /** Allow non-owner users to run Edge TTS when installed, even without a managed Flow Music pool. */
  sharedEdge?: boolean
  /** ElevenLabs SFX executor for shared commercial/non-owner users. */
  runSfx?: (
    job: Extract<CreativeJob, { kind: 'sfx' }>,
    signal: AbortSignal,
  ) => Promise<CreativeOutput>
}
export function withGoogleAudio(
  privateRunner: CreativeRunner,
  allowed: (uid: string) => boolean,
  pool: AudioPool,
  send: typeof fetch = fetch,
  subscription?: SubscriptionAudio,
  opts?: SharedCreativeOptions,
): CreativeRunner {
  const configured = () =>
    pool.state('music') !== 'empty' ||
    pool.state('gemini') !== 'empty' ||
    pool.state('openai') !== 'empty'
  const hasSharedAmbient = opts?.sharedAmbient === true
  const hasSharedSfx = (uid: string) =>
    Boolean(opts?.sharedSfx && opts?.runSfx && privateRunner.capabilities(uid).sfx)
  const hasSharedEdge = (uid: string) =>
    Boolean(
      (opts?.sharedEdge || subscription?.ready() !== undefined) &&
        privateRunner.capabilities(uid).edge,
    )
  const permitted = (uid: string) =>
    allowed(uid) &&
    (privateRunner.allowed(uid) ||
      configured() ||
      subscription?.ready() !== undefined ||
      subscription?.upscaleReady?.() === true ||
      hasSharedAmbient ||
      hasSharedSfx(uid) ||
      hasSharedEdge(uid))
  return {
    allowed: permitted,
    capabilities(uid) {
      const owner = privateRunner.allowed(uid)
      const available = {
        sharedAudio: true,
        audioReady: allowed(uid) && pool.state('gemini') === 'ready',
        openaiReady: allowed(uid) && pool.state('openai') === 'ready',
        apiMusicReady: allowed(uid) && pool.state('music') === 'ready',
      }
      const base = owner
        ? privateRunner.capabilities(uid)
        : { engine: false, edge: false, sfx: false, upscale: false, pooled: true, audioOnly: true }
      const poolUp = Boolean(
        subscription?.upscaleReady && allowed(uid) && subscription.upscaleReady(),
      )
      const upscalePatch = subscription?.upscaleReady
        ? { upscale: poolUp || base.upscale, ...(poolUp ? { sharedUpscale: true } : {}) }
        : {}
      const sharedSfxOn = Boolean(opts?.sharedSfx && allowed(uid) && hasSharedSfx(uid))
      const sfxPatch = opts?.sharedSfx
        ? { sfx: sharedSfxOn || base.sfx, ...(sharedSfxOn ? { sharedSfx: true } : {}) }
        : {}
      const ambientPatch =
        hasSharedAmbient && allowed(uid) ? { sharedAmbient: true } : {}
      const music = subscription?.ready()
      const exposeEdge = music !== undefined || opts?.sharedEdge === true
      const edge = exposeEdge ? allowed(uid) && privateRunner.capabilities(uid).edge : false
      const edgePatch = exposeEdge ? { sharedEdge: edge, edge } : {}
      if (music !== undefined) {
        return {
          ...base,
          ...available,
          ...edgePatch,
          subscriptionMusic: music && allowed(uid),
          ...sfxPatch,
          ...ambientPatch,
          ...upscalePatch,
        }
      }
      return configured()
        ? { ...base, ...available, ...edgePatch, ...sfxPatch, ...ambientPatch, ...upscalePatch }
        : { ...base, ...edgePatch, ...sfxPatch, ...ambientPatch, ...upscalePatch }
    },
    async run(uid, raw, source, signal, shared = false) {
      signal.throwIfAborted()
      const job = creativeJob.parse(raw)
      if ('channel' in job && job.channel === 'sound') throw new Error('CREATIVE_DISABLED')
      if (!permitted(uid)) throw new Error('CREATIVE_DISABLED')
      if (job.kind === 'upscale' && subscription?.upscale && subscription.upscaleReady?.()) {
        if (!source.flowJob) throw new Error('MISSING_VIDEO')
        const out = await subscription.upscale(uid, source.flowJob, job.scale, signal)
        return out.durationMs !== undefined || source.durationMs === undefined
          ? out
          : { ...out, durationMs: source.durationMs }
      }
      if (job.kind === 'ambient' && !shared && hasSharedAmbient) {
        return audioOutput(localSound(job))
      }
      if (job.kind === 'sfx' && !shared && hasSharedSfx(uid)) {
        return opts!.runSfx!(job, signal)
      }
      const managed = subscription?.ready() !== undefined
      if (job.kind === 'music') {
        if (job.channel === 'flow-music') {
          if (!shared || !subscription?.ready()) throw new Error('CREATIVE_DISABLED')
          const input = {
            sound: job.bpm ? job.prompt + '\nTempo: ' + job.bpm + ' BPM' : job.prompt,
            instrumental: job.instrumental,
            lyrics: job.lyrics,
          }
          return audioOutput(await subscription.music(uid, input, signal))
        }
        if ((managed && job.channel !== 'api') || (job.channel && !shared))
          throw new Error('CREATIVE_DISABLED')
      }
      if ((managed || opts?.sharedEdge) && job.kind === 'edge') {
        if (!shared || !privateRunner.capabilities(uid).edge) throw new Error('CREATIVE_DISABLED')
        return edgeSpeech(job, signal)
      }
      if (!shared) {
        const routeConfigured =
          job.kind === 'music' ? pool.state('music') !== 'empty' : pool.state('gemini') !== 'empty'
        if (
          (job.kind === 'voice' && (job.channel || job.prompt.length > 2000)) ||
          !privateRunner.allowed(uid) ||
          (googleJob(job) && (managed || routeConfigured))
        )
          throw new Error('CREATIVE_DISABLED')
        return privateRunner.run(uid, job, source, signal)
      }
      if (job.kind !== 'voice' && job.kind !== 'dialogue' && job.kind !== 'music')
        throw Error('CREATIVE_DISABLED')
      const route: Route =
        job.kind === 'music'
          ? 'music'
          : job.kind === 'voice' && job.channel === 'openai'
            ? 'openai'
            : 'gemini'
      const parts = job.kind === 'voice' ? speechParts(job.prompt) : [job.prompt]
      const pieces: Buffer[] = []
      let size = 0
      for (const prompt of parts) {
        signal.throwIfAborted()
        if (!permitted(uid) || pool.state(route) !== 'ready') throw Error('CREATIVE_DISABLED')
        const key = await pool.select(uid, route)
        if (!key || !permitted(uid) || pool.state(route) !== 'ready') throw Error('STUDIO_TOOL_OFF')
        signal.throwIfAborted()
        let result: Response | 'network' | 'format' = 'network'
        let skipReport = false
        try {
          const openai = job.kind === 'voice' && job.channel === 'openai'
          const headers: Record<string, string> = { 'Content-Type': 'application/json' }
          if (openai) headers.Authorization = 'Bearer ' + key.apiKey
          else headers['x-goog-api-key'] = key.apiKey
          if (job.kind === 'music') headers['Api-Revision'] = '2026-05-20'
          const body = openai
            ? {
                model: STUDIO_OPENAI_SPEECH_MODEL,
                voice: job.voice,
                input: prompt,
                instructions: job.style || undefined,
                response_format: 'pcm',
              }
            : request({ ...job, prompt })
          const response = await send(
            openai
              ? 'https://api.openai.com/v1/audio/speech'
              : 'https://generativelanguage.googleapis.com/v1beta/interactions',
            {
              method: 'POST',
              redirect: 'error',
              headers,
              body: JSON.stringify(body),
              signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
            },
          )
          if (!response.ok) {
            result = response
            await response.body?.cancel()
            throw new CreativeProviderError({
              route,
              reason: 'http',
              upstreamStatus: response.status,
            })
          }
          result = 'format'
          if (
            openai &&
            !/^application\/octet-stream|^audio\/(?:pcm|l16)/i.test(
              response.headers.get('content-type') ?? '',
            )
          )
            throw new CreativeProviderError({ route, reason: 'format' })
          const decoded = openai
            ? { bytes: await readLimited(response, 32 * 1024 * 1024), rawPcm: true }
            : await decode(response)
          if (job.kind !== 'voice') {
            let wavBytes = decoded.bytes
            if (decoded.rawPcm) {
              if (wavBytes.length < 480 || wavBytes.length % 2)
                throw new CreativeProviderError({ route, reason: 'format' })
              const wrapped = pcmWave(wavBytes.length / 2)
              wavBytes.copy(wrapped, 44)
              wavBytes = wrapped
            }
            const output = audioOutput(wavBytes)
            result = response
            return output
          }
          const pcm = decoded.rawPcm ? decoded.bytes : waveSamples(decoded.bytes)
          size += pcm.length
          if (pcm.length < 480 || pcm.length % 2 || size > 64 * 1024 * 1024)
            throw new CreativeProviderError({ route, reason: 'format' })
          pieces.push(pcm)
          result = response
        } catch (err) {
          if (signal.aborted) {
            skipReport = true
            if (err instanceof Error && err.name === 'AbortError') throw err
            signal.throwIfAborted()
          }
          if (err instanceof Error && err.name === 'AbortError') {
            skipReport = true
            throw err
          }
          if (err instanceof CreativeProviderError) throw err
          if (err instanceof Error && err.name === 'TimeoutError') {
            throw new CreativeProviderError({ route, reason: 'timeout' })
          }
          if (result === 'format') {
            throw new CreativeProviderError({ route, reason: 'format' })
          }
          throw new CreativeProviderError({ route, reason: 'network' })
        } finally {
          if (!skipReport) {
            await pool.report(key.memberId, result).catch(() => {})
          }
        }
      }
      signal.throwIfAborted()
      return joinSpeech(pieces, signal)
    },
  }
}
