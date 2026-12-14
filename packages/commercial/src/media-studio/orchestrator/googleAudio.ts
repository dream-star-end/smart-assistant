// One confirmed job -> one pinned route. No automatic fallback on failure.
import type { MusicInput } from '../../flow/music.js'
import type { PoolClient } from 'pg'
import { STUDIO_GOOGLE_AUDIO_MODELS } from '../../platformDefaults.js'
import { HttpError } from '../../http/util.js'
import { type CreativeJob, creativeJob, googleJob } from './creativeContract.js'
import { type CreativeRunner, audioOutput, edgeSpeech } from './creativeRunner.js'

export const AUDIO_POOL = 'google-audio'
type Audio = Extract<CreativeJob, { kind: 'music' | 'voice' | 'dialogue' }>
export interface AudioPool {
  state(): 'empty' | 'ready' | 'paused'
  select(uid: string): Promise<{ memberId: string; apiKey: string } | null>
  report(id: string, result: Response | 'network' | 'format'): Promise<void>
}

// Serialize only admission inside the existing enqueue transaction. Count attempts even if
// the project is later deleted or Google times out. A rejected batch rolls back all holds.
export async function reserveAudio(c: PoolClient, uid: string) {
  await c.query("SELECT pg_advisory_xact_lock(hashtext('studio.google-audio'))")
  const {
    rows: [usage],
  } = await c.query<{ mine: number; total: number; pending: number }>(
    `SELECT count(*)::int AS total, count(*) FILTER (WHERE key=$1)::int AS mine,
      (SELECT count(*)::int FROM studio_tasks WHERE kind='creative' AND status IN ('queued','leased')
       AND payload->>'sharedAudio'='true') AS pending
     FROM rate_limit_events WHERE scope='studio.google-audio' AND created_at>=now()-interval '24 hours'`,
    [uid],
  )
  if (!usage || usage.mine >= 10 || usage.total >= 60)
    throw new HttpError(429, 'STUDIO_AUDIO_QUOTA', 'shared audio limit')
  if (usage.pending >= 6) throw new HttpError(429, 'STUDIO_AUDIO_BUSY', 'audio queue full')
  await c.query(
    "INSERT INTO rate_limit_events(scope,key,blocked) VALUES('studio.google-audio',$1,false)",
    [uid],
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

async function decode(response: Response) {
  const limit = 46 * 1024 * 1024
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
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
    status?: string
    steps: { type: string; content?: { type: string; data?: string }[] }[]
  }
  if (data.status && data.status !== 'completed') throw new Error('INCOMPLETE')
  const items = data.steps
    .flatMap((step) => (step.type === 'model_output' ? (step.content ?? []) : []))
    .filter((part) => part.type === 'audio')
  if (items.length !== 1 || !items[0]?.data) throw new Error('FORMAT')
  const bytes = Buffer.from(items[0].data, 'base64')
  if (bytes.length > 32 * 1024 * 1024) throw new Error('SIZE')
  return audioOutput(bytes)
}

export interface SubscriptionAudio {
  // undefined = no managed pool, false = configured but not ready
  ready(): boolean | undefined
  music(uid: string, input: MusicInput, signal: AbortSignal): Promise<Buffer>
}
export function withGoogleAudio(
  privateRunner: CreativeRunner,
  allowed: (uid: string) => boolean,
  pool: AudioPool,
  send: typeof fetch = fetch,
  subscription?: SubscriptionAudio,
): CreativeRunner {
  const permitted = (uid: string) =>
    allowed(uid) &&
    (privateRunner.allowed(uid) || pool.state() !== 'empty' || subscription?.ready() !== undefined)
  return {
    allowed: permitted,
    capabilities(uid) {
      const owner = privateRunner.allowed(uid)
      const state = pool.state()
      const base = owner
        ? privateRunner.capabilities(uid)
        : { engine: false, edge: false, sfx: false, upscale: false, pooled: true, audioOnly: true }
      const music = subscription?.ready()
      if (music !== undefined) {
        const edge = allowed(uid) && privateRunner.capabilities(uid).edge
        return {
          ...base,
          sharedAudio: true,
          sharedEdge: edge,
          edge,
          subscriptionMusic: music && allowed(uid),
          audioReady: state === 'ready' && allowed(uid),
        }
      }
      return state === 'empty'
        ? base
        : { ...base, sharedAudio: true, audioReady: state === 'ready' && allowed(uid) }
    },
    async run(uid, raw, source, signal, shared = false) {
      signal.throwIfAborted()
      const job = creativeJob.parse(raw)
      if (!permitted(uid)) throw new Error('CREATIVE_DISABLED')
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
      if (managed && job.kind === 'edge') {
        if (!shared || !privateRunner.capabilities(uid).edge) throw new Error('CREATIVE_DISABLED')
        return edgeSpeech(job, signal)
      }
      if (!shared) {
        if (
          !privateRunner.allowed(uid) ||
          (googleJob(job) && (managed || pool.state() !== 'empty'))
        )
          throw new Error('CREATIVE_DISABLED')
        return privateRunner.run(uid, job, source, signal)
      }
      if (
        pool.state() !== 'ready' ||
        (job.kind !== 'voice' && job.kind !== 'dialogue' && job.kind !== 'music')
      )
        throw new Error('CREATIVE_DISABLED')
      const body = JSON.stringify(request(job))
      const key = await pool.select(uid)
      if (!key || !permitted(uid) || pool.state() !== 'ready') throw new Error('STUDIO_TOOL_OFF')
      signal.throwIfAborted()
      let result: Response | 'network' | 'format' = 'network'
      try {
        const response = await send(
          'https://generativelanguage.googleapis.com/v1beta/interactions',
          {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.any([signal, AbortSignal.timeout(180000)]),
            headers: {
              'Content-Type': 'application/json',
              'x-goog-api-key': key.apiKey,
              ...(job.kind === 'music' ? { 'Api-Revision': '2026-05-20' } : {}),
            },
            body,
          },
        )
        if (!response.ok) {
          result = response
          await response.body?.cancel()
          throw new Error('REJECTED')
        }
        result = 'format'
        const output = await decode(response)
        result = response
        return output
      } catch {
        throw new Error('CREATIVE_PROVIDER_FAILED')
      } finally {
        await pool.report(key.memberId, result).catch(() => {})
      }
    },
  }
}
