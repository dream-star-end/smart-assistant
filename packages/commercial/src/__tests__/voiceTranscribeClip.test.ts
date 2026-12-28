import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createVoiceTranscribeHandler } from '../ws/voiceTranscribe.js'
import { VOICE_TRANSCRIBE_LIMIT_IDS as LIM } from '../ws/voiceTranscribeLimits.js'

const fresh = () => new AbortController().signal
const fixture = { jwtSecret: 'test', openAiApiKey: 'fake-static' }

// Minimal in-memory container fixtures. No recording, network or credentials.
function wav(bytes = 320) {
  const b = Buffer.alloc(44 + bytes)
  b.write('RIFF')
  b.writeUInt32LE(b.length - 8, 4)
  b.write('WAVEfmt ', 8)
  b.writeUInt32LE(16, 16)
  b.writeUInt16LE(1, 20)
  b.writeUInt16LE(1, 22)
  b.writeUInt32LE(8000, 24)
  b.writeUInt32LE(16000, 28)
  b.writeUInt16LE(2, 32)
  b.writeUInt16LE(16, 34)
  b.write('data', 36)
  b.writeUInt32LE(bytes, 40)
  return b
}
function opus(seconds: number) {
  function page(seq: number, body: Buffer) {
    const b = Buffer.alloc(28)
    b.write('OggS')
    b[5] = seq === 0 ? 2 : seq === 2 ? 4 : 0
    if (seq === 2) b.writeUInt32LE(seconds * 48000 + 312, 6)
    b.writeUInt32LE(seq, 18)
    b[26] = 1
    b[27] = body.length
    return Buffer.concat([b, body])
  }
  const header = Buffer.alloc(19)
  header.write('OpusHead')
  header[8] = 1
  header[9] = 1
  header.writeUInt16LE(312, 10)
  return Buffer.concat([
    page(0, header),
    page(1, Buffer.from('OpusTags')),
    page(2, Buffer.from([248, 255, 254])),
  ])
}

test('paired voice uses existing resolver, dispatcher, ASR language and raw transcript, no polishing', async (t) => {
  const posts: RequestInit[] = []
  let lookups = 0
  const h = createVoiceTranscribeHandler({
    ...fixture,
    asrLanguage: 'en-US',
    openCodeGoApiKey: 'unused',
    resolveOpenAiApiKey: async () => {
      lookups++
      return ' pool-fixture '
    },
    fetchImpl: async (_url, init) => {
      posts.push(init!)
      return Response.json({ text: '  first\nline  ' })
    },
  })
  t.after(() => h.shutdown())
  const frame = Buffer.alloc(417)
  frame.set([255, 251, 144, 0])
  const formats: [Buffer, string, string][] = [
    [wav(), 'audio/wav', 'audio.wav'],
    [opus(1), 'audio/ogg;codecs=opus', 'audio.ogg'],
    [Buffer.concat([frame, frame]), 'audio/mp3', 'audio.mp3'],
  ]
  for (const [bytes, mime, name] of formats) {
    assert.equal(await h.transcribeClip!(3n, bytes, mime, fresh()), 'first line')
    const init = posts.at(-1)!
    assert.ok((init as { dispatcher?: unknown }).dispatcher)
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer pool-fixture')
    const form = init.body
    assert.ok(form instanceof FormData)
    assert.equal(form.get('model'), 'gpt-transcribe')
    assert.equal(form.get('language'), 'en')
    assert.equal(form.get('prompt'), null)
    const file = form.get('file')
    assert.ok(file instanceof Blob)
    assert.equal((file as File).name, name)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
  }
  assert.equal(h.activeCount(), 0)
  assert.equal(lookups, 3)
  assert.equal(posts.length, 3)
})

test('empty, invalid, unsupported or out-of-budget clips never resolve a key or upload', async (t) => {
  let lookups = 0
  let posts = 0
  const hits: string[] = []
  const h = createVoiceTranscribeHandler({
    ...fixture,
    maxBufferedAudioBytes: 1024,
    maxSeconds: 10,
    resolveOpenAiApiKey: async () => {
      lookups++
      return 'fake'
    },
    fetchImpl: async () => {
      posts++
      return Response.json({ text: 'unexpected' })
    },
    onLimitHit: (e) => {
      hits.push(e.limitId)
    },
  })
  t.after(() => h.shutdown())
  const examples: [Buffer, string][] = [
    [Buffer.alloc(0), 'audio/wav'],
    [wav(), 'audio/silk'],
    [Buffer.from('bad'), 'audio/wav'],
    [wav(1024), 'audio/wav'],
    [opus(11), 'audio/ogg'],
    [opus(1).subarray(0, -1), 'audio/opus'],
    [Buffer.concat([opus(1), opus(1)]), 'audio/ogg'],
    [wav(), 'audio/ogg'],
  ]
  for (const [bytes, mime] of examples)
    assert.equal(await h.transcribeClip!(3n, bytes, mime, fresh()), undefined)
  assert.equal(await h.transcribeClip!(3n, wav(), 'audio/wav', AbortSignal.abort()), undefined)
  assert.equal(posts, 0)
  assert.equal(lookups, 0)
  assert.equal(h.activeCount(), 0)
  assert.ok(hits.includes(LIM.bufferedAudioMaxBytes))
  assert.ok(hits.includes(LIM.sessionMaxSeconds))
})

test('missing, invalid and rejected keys skip the upload, even with a static test key or Deepgram', async (t) => {
  let posts = 0
  let dg = 0
  for (const resolveOpenAiApiKey of [
    async () => null,
    async () => 'bad\nkey',
    async () => {
      throw new Error('test')
    },
  ]) {
    const h = createVoiceTranscribeHandler({
      ...fixture,
      deepgramApiKey: 'unused',
      resolveOpenAiApiKey,
      createDeepgramSocket: () => {
        dg++
        throw new Error('unexpected')
      },
      fetchImpl: async () => {
        posts++
        return Response.json({ text: 'unexpected' })
      },
    })
    t.after(() => h.shutdown())
    assert.equal(await h.transcribeClip!(3n, wav(), 'audio/wav', fresh()), undefined)
    assert.equal(h.activeCount(), 0)
  }
  assert.equal(dg, 0)
  assert.equal(posts, 0)
})

test('shared per-user and global limits, detach and shutdown release all slots and stop upstream work', async () => {
  const signals: AbortSignal[] = []
  const h = createVoiceTranscribeHandler({
    ...fixture,
    maxPerUser: 1,
    maxGlobal: 2,
    fetchImpl: async (_url, init) => {
      signals.push(init!.signal!)
      return new Promise<Response>(() => {})
    },
  })
  const send = (id: bigint, signal = fresh()) => h.transcribeClip!(id, wav(), 'audio/wav', signal)
  const stop = new AbortController()
  const a = send(1n, stop.signal)
  assert.equal(h.activeCount(), 1)
  assert.equal(await send(1n), undefined)
  const b = send(2n)
  assert.equal(h.activeCount(), 2)
  assert.equal(await send(3n), undefined)
  stop.abort()
  assert.equal(await a, undefined)
  assert.equal(h.activeCount(), 1)
  assert.ok(signals[0]?.aborted)
  await h.shutdown()
  assert.equal(await b, undefined)
  assert.equal(await send(4n), undefined)
  assert.equal(h.activeCount(), 0)
  assert.ok(signals[1]?.aborted)
  assert.equal(signals.length, 2)
})

test('cancellation while resolving the pool key and transcribe timeout both release slots', async (t) => {
  let resolve!: (value: string) => void
  const lookup = new Promise<string>((r) => {
    resolve = r
  })
  let posts = 0
  const hits: string[] = []
  const h = createVoiceTranscribeHandler({
    ...fixture,
    openAiTranscribeTimeoutMs: 500,
    resolveOpenAiApiKey: () => lookup,
    onLimitHit: (e) => {
      hits.push(e.limitId)
    },
    fetchImpl: async () => {
      posts++
      return new Promise<Response>(() => {})
    },
  })
  t.after(() => h.shutdown())
  const stop = new AbortController()
  const clip = h.transcribeClip!(2n, wav(), 'audio/wav', stop.signal)
  stop.abort()
  assert.equal(await clip, undefined)
  assert.equal(h.activeCount(), 0)
  resolve('unused')
  assert.equal(await h.transcribeClip!(2n, wav(), 'audio/wav', fresh()), undefined)
  assert.equal(posts, 1)
  assert.equal(h.activeCount(), 0)
  assert.ok(hits.includes(LIM.openAiTranscribeTimeoutMs))
})
