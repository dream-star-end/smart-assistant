import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildComposeJob } from '../orchestrator/composeJob.js'
import { creativeInputHint, creativeJob, creativeRequest, googleJob, providerFor, parseTranscript } from '../orchestrator/creativeContract.js'
import { creativeInputs, creativeJobCreditPrice } from '../orchestrator/creativeStudio.js'
import { soundRequest, withOfficialSound } from '../orchestrator/officialSound.js'
import { MediaProviderError } from '../providers/types.js'
import { soundNodeJob } from '../workflow/audioNodes.js'
import {
  GCLI_DRIVER,
  type CreativeRunner,
  audioOutput,
  localSound,
  makePersonalRunner,
} from '../orchestrator/creativeRunner.js'
import {
  type InterpretContext,
  autoApply,
  buildInterpretPrompt,
  parseInterpretation,
} from '../orchestrator/interpret.js'

const shotId = randomUUID()
const sourceId = randomUUID()
const ctx: InterpretContext = {
  annotation: {
    kind: 'text',
    targetKind: 'shot',
    text: '给这段加雨声和对白',
    geom: null,
    tStartMs: null,
    tEndMs: null,
  },
  shotId,
  shots: [{ id: shotId, ordinal: 0, startSec: 0, durationSec: 5 }],
  lines: [],
  voices: [],
  takes: [],
  creative: {
    audio: [sourceId],
    video: [],
    images: [],
    sfx: false,
    labels: { [sourceId]: '雨夜录音' },
  },
}
const rain = { kind: 'ambient', seconds: 3, sound: 'rain' } as const
const dialogue = { kind: 'dialogue', prompt: 'A: 听。\nB: 是雨。', voice: 'Kore', voice2: 'Puck' }
const song = { kind: 'music', prompt: '爵士', instrumental: false, lyrics: '窗外雨声', bpm: 88 }
function plan(jobs: unknown[], context: InterpretContext = ctx) {
  return parseInterpretation(
    JSON.stringify({ op: 'create_media', args: { jobs }, confidence: 1, explanation: '已完成' }),
    context,
  )
}
const privateRunner: CreativeRunner = {
  allowed: () => true,
  capabilities: () => ({ engine: false, edge: false, upscale: false, sfx: false, sharedAudio: true }),
  run: async () => { throw new Error('wrong provider') },
}
const soundFx = { kind: 'sfx', channel: 'sound', prompt: '窗外的雨声', seconds: 5 } as const
const soundVoice = { kind: 'voice', channel: 'sound', prompt: '雨停了。', voice: 'female' } as const
const soundMusic = { kind: 'music', channel: 'sound', prompt: '器乐', instrumental: true } as const

test('Sound: owner and installation gate, single probe, revocation, no fallback or shared quota', async () => {
  let probes = 0
  let allowed = true
  const base = { ...privateRunner, allowed: () => allowed }
  const call = async () => { probes++; return { ok: true, voice: true } }
  assert.equal(withOfficialSound(base, false, '', call), base)
  const runner = withOfficialSound(base, true, '', call)
  await runner.prepareSound!('4')
  assert.equal(probes, 0)
  await Promise.all([runner.prepareSound!('3'), runner.prepareSound!('3')])
  assert.equal(probes, 1)
  assert.deepEqual(runner.capabilities('3').sound, { voice: true })
  assert.equal(runner.capabilities('4').sound, undefined)
  const signal = new AbortController().signal
  const source = { soundRequestId: 'task' }
  await assert.rejects(runner.run('3', soundFx, {}, signal), /Sound/)
  await assert.rejects(runner.run('3', soundFx, source, signal, true), /Sound/)
  await assert.rejects(runner.run('4', soundFx, source, signal), /Sound/)
  await assert.rejects(runner.run('3', rain, {}, signal), /wrong provider/)
  allowed = false
  assert.equal(runner.capabilities('3').sound, undefined)
  await assert.rejects(runner.run('3', soundFx, source, signal), /Sound/)
  assert.equal(probes, 1)
  const unavailable = withOfficialSound(privateRunner, true, '', async () => { throw new Error('private') })
  await unavailable.prepareSound!('3')
  assert.equal(unavailable.capabilities('3').sound, undefined)
  await assert.rejects(unavailable.run('3', soundFx, source, signal), /Sound/)
})

test('Sound: ambiguous provider result is private and cannot be resubmitted across a restart', async () => {
  const root = mkdtempSync(join(tmpdir(), 'test-sound-'))
  let generated = 0
  try {
    const make = () => withOfficialSound(privateRunner, true, root, async req => {
      if (req.op === 'status') return { ok: true }
      generated++
      throw new Error('private.example')
    })
    const source = { soundRequestId: randomUUID() }
    const signal = new AbortController().signal
    await assert.rejects(make().run('3', soundVoice, source, signal), /Sound/)
    assert.equal(generated, 0)
    for (let i = 0; i < 2; i++) {
      await assert.rejects(make().run('3', soundFx, source, signal), (e: Error & { code?: string }) =>
        e.code === 'SOUND_UNCERTAIN' && !e.message.includes('private.example'))
    }
    assert.equal(generated, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Sound (P0-5): SOUND_BUSY is retryable and clears its receipt so retry succeeds without SOUND_UNCERTAIN', async () => {
  const root = mkdtempSync(join(tmpdir(), 'test-sound-busy-'))
  let attempts = 0
  try {
    const wav = localSound(rain)
    const runner = withOfficialSound(privateRunner, true, root, async req => {
      if (req.op === 'status') return { ok: true, voice: true }
      attempts++
      if (attempts === 1) {
        throw new MediaProviderError('SOUND_BUSY', true, 'Sound 正在处理其他创作。')
      }
      return { ok: true, audio: wav.toString('base64'), sidecar: Buffer.from('receipt').toString('base64') }
    })
    const source = { soundRequestId: randomUUID() }
    const signal = new AbortController().signal
    await assert.rejects(runner.run('3', soundFx, source, signal), (e: Error & { code?: string; retryable?: boolean }) =>
      e.code === 'SOUND_BUSY' && e.retryable === true)
    const out = await runner.run('3', soundFx, source, signal)
    assert.equal(out.mime, 'audio/wav')
    assert.equal(attempts, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Sound: four canvas operations use the same strict job, duration and pricing contract', async () => {
  const runner = withOfficialSound(privateRunner, true, '', async () => ({ ok: true, voice: true }))
  await runner.prepareSound!('3')
  const fx = (config: Record<string, unknown>) => soundNodeJob(
    { kind: 'gen_sfx', config: { channel: 'sound', ...config } }, '窗外的雨声', '3', runner)
  const tts = (config: Record<string, unknown>) => soundNodeJob(
    { kind: 'gen_tts', config: { channel: 'sound', ...config } }, '雨停了。', '3', runner)
  const music = (config: Record<string, unknown>) => soundNodeJob(
    { kind: 'gen_music', config: { channel: 'sound', ...config } }, '器乐', '3', runner)
  assert.deepEqual(fx({}), soundFx)
  assert.equal(soundRequest(fx({ mode: 'ambient', sound: 'wind' })).op, 'ambient')
  assert.equal(soundRequest(tts({ soundVoice: 'female' })).op, 'voice')
  assert.match(soundRequest(music({ bpm: 90 })).description, /90 BPM/)
  assert.throws(() => fx({ mode: 'invalid' }))
  assert.throws(() => fx({ seconds: 16 }))
  assert.throws(() => tts({ voiceId: 'user-provided' }))
  assert.throws(() => tts({ soundVoice: 'coral' }))
  assert.throws(() => tts({ text: '雨'.repeat(600) }))
  for (const invalid of [{ lyrics: 'song' }, { instrumental: false }, { trackId: 'existing' }, { seconds: 61 }])
    assert.throws(() => music(invalid))
  assert.throws(() => soundNodeJob({ kind: 'gen_tts', config: { channel: 'sound' } }, 'hi', '4', runner))
  for (const job of [soundVoice, soundMusic, soundFx, { ...rain, channel: 'sound' }]) {
    const data = creativeJob.parse(job)
    assert.equal(googleJob(data), false)
    assert.equal(providerFor(data), 'OpenAI Sound')
    assert.equal(creativeJobCreditPrice(data), creativeJobCreditPrice({ ...data, channel: undefined } as typeof data))
  }
  assert.equal(creativeJob.safeParse({ ...soundVoice, voice: 'Kore' }).success, false)
  assert.equal(creativeJob.safeParse({ ...song, channel: 'sound' }).success, false)
})

test('director keeps explicitly requested Sound music on Sound, never auto applies', () => {
  const soundCtx = { ...ctx, creative: { ...ctx.creative!, sound: { voice: true }, subscriptionMusic: true } }
  assert.equal(plan([soundMusic], ctx).op, null)
  assert.equal(plan([soundVoice], { ...ctx, creative: { ...ctx.creative!, sound: { voice: false } } }).op, null)
  const result = plan([soundMusic, soundVoice, soundFx], soundCtx)
  assert.equal(result.op, 'create_media')
  if (result.op === 'create_media') assert.ok(result.args.jobs.every(j => 'channel' in j && j.channel === 'sound'))
  assert.equal(autoApply(result, 'max'), false)
})

test('director: selected timing is factual, shot-scoped and independent of operation permissions', async () => {
  const clip = randomUUID()
  const other = randomUUID()
  const rows = [
    { id: sourceId, mime: 'audio/wav', observed_ms: 134750, label: '音频' },
    { id: clip, mime: 'video/mp4', observed_ms: 8100, label: '视频', job: 'flow' },
    { id: other, mime: 'audio/wav', observed_ms: 9000, label: '其他', shot: randomUUID() },
  ]
  const creative = await creativeInputs(
    { query: async () => ({ rows }) } as unknown as Parameters<typeof creativeInputs>[0],
    { capabilities: () => ({ audioOnly: true, pooled: true }) } as unknown as Parameters<typeof creativeInputs>[1],
    randomUUID(), '2506', shotId,
  )
  const prompt = (refs: unknown) => buildInterpretPrompt({
    ...ctx, creative,
    annotation: { ...ctx.annotation, text: '多长？\n画布引用（仅作为参考数据）：' + JSON.stringify(refs) },
  }, false)
  const selected = prompt([{ kind: 'audio', sourceId, durationMs: 999 }])
  assert.match(selected, /第1项 134\.75 秒/)
  assert.doesNotMatch(selected, /8\.1 秒|0\.999 秒/)
  assert.match(prompt([{ kind: 'video', sourceId: clip }]), /第1项 8\.1 秒/)
  assert.doesNotMatch(prompt([{ kind: 'audio', sourceId: other }]), /画布引用时长/)
  assert.doesNotMatch(prompt([{ kind: 'video', sourceId }]), /画布引用时长/)
  assert.doesNotMatch(prompt([null, { sourceId: '__proto__' }]), /画布引用时长/)
  assert.equal(plan([{ kind: 'captions', sourceId }], { ...ctx, creative }).op, null)
  assert.equal(plan([{ kind: 'upscale', sourceId: clip, scale: '4k' }], { ...ctx, creative }).op, null)
})
test('director: selected shot is bound, named sources are grounded and high confidence never auto-spends', () => {
  const result = plan([rain, dialogue, song])
  assert.ok(result.op === 'create_media')
  assert.deepEqual(
    result.args.jobs.map((x) => x.shotId),
    [shotId, shotId, shotId],
  )
  assert.equal(autoApply(result, 'max'), false)
  assert.match(buildInterpretPrompt(ctx, false), /雨夜录音/)
  assert.equal(plan([{ kind: 'captions', sourceId }]).op, 'create_media')
  assert.equal(
    plan([{ kind: 'flow', mode: 't2i', aspect: '16:9', prompt: '雨夜', model: 'nano3' }]).op,
    'create_media',
  )
  assert.equal(plan([rain], { ...ctx, creative: undefined }).op, null)
  for (const jobs of [
    [{ ...rain, shotId: randomUUID() }],
    [rain, dialogue, song, rain],
    [{ kind: 'captions', sourceId: randomUUID() }],
    [{ kind: 'upscale', sourceId, scale: '4k' }],
    [{ kind: 'sfx', prompt: 'rain', seconds: 5 }],
    [{ ...rain, path: '/etc' }],
  ]) {
    const rejected = plan(jobs)
    assert.equal(rejected.op, null)
    assert.notEqual(rejected.explanation, '已完成')
  }
})
test('only supported dialogue/music/provider arguments and explicit confirmation are accepted', () => {
  for (const bad of [
    { ...dialogue, voice2: 'Kore' },
    { ...dialogue, prompt: 'A: 你好' },
    { ...song, instrumental: true },
    { ...song, bpm: 999 },
    { ...rain, seconds: 60 },
    { kind: 'voice', prompt: 'a', voice: '--api-key' },
  ]) {
    assert.equal(creativeJob.safeParse(bad).success, false)
  }
  assert.equal(creativeRequest.safeParse({ job: rain, requestId: randomUUID() }).success, false)
})
test('local renderer returns true PCM and denies a different user even on the same bridge', async () => {
  const r = await makePersonalRunner({
    isAllowed: () => true,
    bridgeOnline: () => true,
    view: async () => null,
  })
  await assert.rejects(r.run('2', rain, {}, new AbortController().signal), /DISABLED/)
  for (const sound of ['rain', 'wind', 'sea', 'chime', 'impact'] as const) {
    const output = audioOutput(localSound({ ...rain, sound }))
    assert.equal(output.durationMs, 3000)
    assert.equal(output.mime, 'audio/wav')
    assert.ok(output.bytes?.subarray(44).some((x) => x !== 0))
  }
  assert.throws(() => audioOutput(Buffer.from('not audio')))
})
test('mixed gain, subtitle offsets, real clip limits and both export formats', () => {
  const cues = parseTranscript('[00:00] 风\n[00:00:01.50] 雨', 4)
  const base = { shotId, assetId: sourceId, offsetSec: 0.5, gainDb: -12, durationMs: 4000 }
  const input = {
    aspect: '16:9' as const,
    lines: [],
    music: null,
    shots: [
      { id: 'intro', ordinal: 0, videoSha: 'a', videoSec: 2, durationSec: 4 },
      { id: shotId, ordinal: 1, videoSha: 'b', videoSec: 3, durationSec: 3 },
    ],
    layers: [
      { ...base, kind: 'ambient' as const, sha: 'wav', mime: 'audio/wav' },
      { ...base, kind: 'captions' as const, sha: null, mime: 'text/plain', cues },
    ],
  }
  const j = buildComposeJob({ ...input, variant: { resolution: '1080p', subtitles: 'srt' } })
  assert.deepEqual(j.spec.voice, [{ file: 'layer0.wav', startSec: 2.5, gainDb: -12 }])
  assert.equal(j.files['layer0.wav'], 'wav')
  assert.match(j.srt!, /00:00:04,000 --> 00:00:05,000/)
  const burn = buildComposeJob({ ...input, variant: { resolution: '1080p', subtitles: 'burn' } })
  assert.match(burn.texts['subs.ass']!, /雨/)
})
test('offline CLI contract passes text, audio and lyrics as data, and reads just the result', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'studio-argv-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fake = join(root, 'fake.py')
  writeFileSync(
    fake,
    `import sys,json,pathlib
a=sys.argv[1:]
d={"args":a}
if '--file' in a: d["text"]=pathlib.Path(a[a.index('--file')+1]).read_text()
if 'stt' in a:
 i=a.index('stt')+1
 if a[i]=='-m': i+=2
 d["audio"]=pathlib.Path(a[i]).read_text()
pathlib.Path(a[a.index('--out')+1]).write_text(json.dumps(d))
`,
  )
  const driver = GCLI_DRIVER.replace(
    '"/home/agent/.openclaude/bin/gcli"',
    `sys.executable,${JSON.stringify(fake)}`,
  )
  const invoke = (job: unknown) =>
    JSON.parse(
      execFileSync('python3', ['-I', '-B', '-c', driver], {
        encoding: 'utf8',
        input: JSON.stringify({ job, mime: 'audio/wav', audio: 'd2F2' }),
      }),
    )
  const d = invoke(dialogue)
  assert.equal(d.text, dialogue.prompt)
  assert.ok(d.args.includes('--dialogue'))
  assert.deepEqual(invoke({ ...song, prompt: '--test' }).args.slice(-3), [
    '--lyrics=窗外雨声',
    '--',
    '--test',
  ])
  const captions = invoke({ kind: 'captions' })
  assert.equal(captions.audio, 'wav')
  const mIdx = captions.args.indexOf('-m')
  assert.ok(mIdx > captions.args.indexOf('stt'), 'captions stt must pass -m flag')
  assert.equal(captions.args[mIdx + 1], 'gemini-3.8-flash')
  assert.ok(captions.args.includes('--timestamps'))
})

test('shared audio: pinned Google requests, no owner fallback or cross-tool access', async () => {
  const { withGoogleAudio } = await import('../orchestrator/googleAudio.js')
  const local = await makePersonalRunner({
    isAllowed: () => true,
    bridgeOnline: () => true,
    view: async () => null,
  })
  const calls: Request[] = []
  const feedback: string[] = []
  let state: 'empty' | 'ready' | 'paused' = 'ready'
  let response = 200
  const runner = withGoogleAudio(
    local,
    (uid) => uid !== '4',
    {
      state: () => state,
      select: async (uid) => {
        assert.equal(uid, '52')
        return { apiKey: 'fixture-only', memberId: '42' }
      },
      report: async (id, r) => {
        assert.equal(id, '42')
        feedback.push(typeof r === 'string' ? r : String(r.status))
      },
    },
    async (url, init) => {
      calls.push(new Request(url, init))
      if (response !== 200) return new Response('private provider details', { status: response })
      return Response.json({
        status: 'completed',
        steps: [
          {
            type: 'model_output',
            content: [
              { type: 'text', text: 'ignore' },
              { type: 'audio', data: localSound(rain).toString('base64') },
            ],
          },
        ],
      })
    },
  )
  const caps = runner.capabilities('52')
  assert.equal(caps.audioOnly, true)
  assert.equal(caps.engine, false)
  assert.equal(caps.audioReady, true)
  const source = { ...ctx, creative: { ...ctx.creative!, ...caps, audio: [] } }
  assert.equal(plan([rain], source).op, null)
  assert.equal(plan([song, dialogue], source).op, 'create_media')
  const prompt = buildInterpretPrompt(source, false)
  assert.match(prompt, /Gemini 辅助密钥/)
  assert.doesNotMatch(prompt, /kind:"(?:edge|captions|upscale|ambient)"/)
  const run = (job: unknown, id = '52', shared = true) =>
    runner.run(id, creativeJob.parse(job), {}, new AbortController().signal, shared)
  await assert.rejects(run(rain))
  await assert.rejects(run(dialogue, '4'))
  await assert.rejects(run(song, '52', false))
  await assert.rejects(run(song, '3', false))
  assert.equal(calls.length, 0)
  for (const j of [
    song,
    dialogue,
    { kind: 'voice', voice: 'Kore', prompt: '听雨', style: '清晰' },
  ]) {
    const out = await run(j)
    assert.equal(out.durationMs, 3000)
    assert.equal(out.mime, 'audio/wav')
  }
  for (const req of calls) {
    assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/interactions')
    assert.equal(req.headers.get('x-goog-api-key'), 'fixture-only')
    assert.equal(req.redirect, 'error')
  }
  const [music, talk, voice] = await Promise.all(calls.map((r) => r.json()))
  assert.match(music.input, /88 BPM\nLyrics:\n窗外雨声/)
  assert.equal(music.model, 'lyria-3.5')
  assert.equal(music.store, false)
  assert.equal(talk.generation_config.speech_config.speakers[1].voice, 'Puck')
  assert.equal(talk.input[0].content[0].annotations[0].speaker, 'A')
  assert.equal(voice.input[0].content[0].annotations[0].style, '清晰')
  assert.equal(voice.generation_config.speech_config[0].voice, 'Kore')
  response = 429
  await assert.rejects(run(song), { message: 'CREATIVE_PROVIDER_FAILED' })
  assert.deepEqual(feedback, ['200', '200', '200', '429'])
  state = 'paused'
  assert.equal(runner.capabilities('52').audioReady, false)
  await assert.rejects(run(song, '3'))
  state = 'empty'
  assert.equal(runner.allowed('52'), false)
  await assert.rejects(run(song, '3'))
  assert.equal(calls.length, 4)
})

test('subscription wins over paid music, fails closed, and director cannot select a key', async () => {
  const { withGoogleAudio } = await import('../orchestrator/googleAudio.js')
  let enabled = true
  let attempts = 0
  let keyCalls = 0
  const runner = withGoogleAudio(
    {
      allowed: (uid) => uid === '3',
      capabilities: () => ({ engine: true, edge: true, upscale: true, sfx: true }),
      run: async () => assert.fail('owner credential leaked'),
    },
    (uid) => uid !== '4',
    {
      state: () => 'ready',
      select: async () => {
        keyCalls++
        return null
      },
      report: async () => {},
    },
    async () => assert.fail('unexpected API request'),
    {
      ready: () => enabled,
      music: async (uid, input) => {
        assert.equal(uid, '52')
        assert.match(input.sound, /88 BPM/)
        assert.equal(input.lyrics, '窗外雨声')
        if (++attempts > 1) throw Error('UNKNOWN_RESULT')
        return localSound(rain)
      },
    },
  )
  const caps = runner.capabilities('52')
  const context = { ...ctx, creative: { ...ctx.creative!, ...caps } }
  assert.equal(caps.subscriptionMusic, true)
  assert.equal(caps.engine, false)
  assert.equal(caps.sharedEdge, true)
  assert.match(buildInterpretPrompt(context, false), /Flow Music/)
  const result = plan(
    [song, { kind: 'edge', prompt: '你好', voice: 'zh-CN-XiaoxiaoNeural' }],
    context,
  )
  assert.ok(result.op === 'create_media')
  const job = creativeJob.parse(result.args.jobs[0])
  assert.ok(job.kind === 'music' && job.channel === 'flow-music')
  assert.equal(plan([{ ...song, channel: 'api' }], context).op, null)
  const run = (id = '52', confirmed = true) =>
    runner.run(id, job, {}, new AbortController().signal, confirmed)
  await assert.rejects(run('4'))
  await assert.rejects(run('3', false))
  await assert.rejects(
    runner.run('52', creativeJob.parse(song), {}, new AbortController().signal, true),
  )
  assert.equal((await run()).durationMs, 3000)
  await assert.rejects(run(), /UNKNOWN_RESULT/)
  enabled = false
  await assert.rejects(run())
  assert.equal(
    plan([song], { ...ctx, creative: { ...ctx.creative!, ...runner.capabilities('52') } }).op,
    null,
  )
  assert.equal(attempts, 2)
  assert.equal(keyCalls, 0)
  await assert.rejects(
    runner.run(
      '52',
      creativeJob.parse({ ...song, channel: 'api' }),
      {},
      new AbortController().signal,
      true,
    ),
  )
  assert.equal(keyCalls, 1)
})

test('platform speech: provider, script and voice stay pinned across segments; no partial result or fallback', async () => {
  const { withGoogleAudio } = await import('../orchestrator/googleAudio.js')
  const { speechParts, waveSamples } = await import('../orchestrator/speech.js')
  const job = {
    kind: 'voice',
    channel: 'openai',
    voice: 'coral',
    style: '温暖',
    prompt: '雨。'.repeat(245),
  }
  assert.ok(!creativeJob.safeParse({ ...job, voice: 'Kore' }).success)
  assert.ok(!creativeJob.safeParse({ ...job, channel: undefined }).success)
  assert.ok(!creativeJob.safeParse({ ...job, prompt: '雨'.repeat(3201) }).success)
  const emoji = '雨'.repeat(479) + '🌧️雨'
  assert.equal(speechParts(emoji)[0]!.length, 479)
  assert.equal(speechParts(emoji).join(''), emoji)
  let enabled = true
  let failAt = 0
  const calls: string[] = []
  const runner = withGoogleAudio(
    {
      allowed: () => false,
      capabilities: () => ({ engine: false, sfx: false, upscale: false, edge: false }),
      run: async () => assert.fail('unexpected private route'),
    },
    () => true,
    {
      state: (route) => (route === 'openai' && enabled ? 'ready' : 'empty'),
      select: async (uid, route) => {
        assert.equal(uid, '52')
        assert.equal(route, 'openai')
        return { apiKey: 'fixture-only', memberId: '42' }
      },
      report: async () => {},
    },
    async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/audio/speech')
      assert.equal(init?.redirect, 'error')
      const headers = new Headers(init?.headers)
      assert.equal(headers.get('authorization'), 'Bearer fixture-only')
      assert.equal(headers.has('x-goog-api-key'), false)
      const data = JSON.parse(String(init?.body))
      assert.equal(data.voice, 'coral')
      assert.equal(data.instructions, '温暖')
      assert.equal(data.response_format, 'pcm')
      calls.push(data.input)
      if (calls.length === failAt) return new Response('unavailable', { status: 403 })
      return new Response(new Uint8Array(48000).fill(calls.length), {
        headers: { 'content-type': 'audio/pcm' },
      })
    },
  )
  const caps = runner.capabilities('52')
  const source = { ...ctx, creative: { ...ctx.creative!, ...caps } }
  assert.equal(caps.audioReady, false)
  assert.equal(plan([dialogue], source).op, null)
  assert.equal(plan([job], source).op, 'create_media')
  const run = (shared = true) =>
    runner.run('52', creativeJob.parse(job), {}, new AbortController().signal, shared)
  await assert.rejects(run(false))
  const result = await run()
  assert.equal(result.durationMs, 2150)
  assert.equal(calls.length, 2)
  assert.equal(calls.join(''), job.prompt)
  const pcm = waveSamples(result.bytes!)
  assert.equal(pcm[0], 1)
  assert.equal(pcm[48000], 0)
  // Second request returned twice the level; the joined take matches the first.
  assert.equal(pcm.readInt16LE(pcm.length - 2), 257)
  assert.throws(() => waveSamples(result.bytes!.subarray(0, -1)))
  failAt = 4
  await assert.rejects(run(), { message: 'CREATIVE_PROVIDER_FAILED' })
  enabled = false
  await assert.rejects(run())
  assert.equal(calls.length, 4)
})

test('OCV5-1546: pooled Flow upscale works for owner and non-owner via personalRunner, withGoogleAudio, and creativeInputs', async () => {
  const { withGoogleAudio } = await import('../orchestrator/googleAudio.js')
  let poolOnline = true
  const upscaleCalls: Array<{ uid: string; flowJob: string; scale: string }> = []
  const mp4Bytes = Buffer.from('00000018ftypmp42')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const personal = await makePersonalRunner({
    isAllowed: (uid) => uid !== '4',
    bridgeOnline: () => false,
    view: async () => null,
    poolView: () => ({ managed: true } as never),
    poolUpscaleOnline: () => poolOnline,
    upscalePooled: async (uid, flowJob, scale) => {
      upscaleCalls.push({ uid, flowJob, scale })
      return { bytes: mp4Bytes, mime: 'video/mp4' }
    },
  })
  assert.equal(personal.capabilities('3').upscale, true)
  const personalOut = await personal.run(
    '3',
    { kind: 'upscale', sourceId, scale: '4k' },
    { flowJob: 'flow-job-owner', durationMs: 5000 },
    new AbortController().signal,
  )
  assert.equal(personalOut.mime, 'video/mp4')
  assert.equal(personalOut.durationMs, 5000)
  assert.deepEqual(upscaleCalls[0], { uid: '3', flowJob: 'flow-job-owner', scale: '4k' })

  let audioPoolSelects = 0
  const wrapped = withGoogleAudio(
    personal,
    (uid) => uid !== '4',
    {
      state: () => 'empty',
      select: async () => {
        audioPoolSelects++
        return null
      },
      report: async () => {},
    },
    async () => assert.fail('unexpected HTTP call'),
    {
      ready: () => true,
      music: async () => assert.fail('unexpected music call'),
      upscaleReady: () => poolOnline,
      upscale: async (uid, flowJob, scale) => {
        upscaleCalls.push({ uid, flowJob, scale })
        return { bytes: pngBytes, mime: 'image/png' }
      },
    },
  )

  const memberCaps = wrapped.capabilities('52')
  assert.equal(memberCaps.upscale, true)
  assert.equal(memberCaps.sharedUpscale, true)
  assert.equal(memberCaps.audioOnly, true)
  assert.equal(wrapped.capabilities('4').upscale, false)
  assert.equal(wrapped.capabilities('4').sharedUpscale, undefined)

  const memberOut = await wrapped.run(
    '52',
    { kind: 'upscale', sourceId, scale: '1080p' },
    { flowJob: 'flow-job-img-1' },
    new AbortController().signal,
    false,
  )
  assert.equal(memberOut.mime, 'image/png')
  assert.deepEqual(upscaleCalls[1], { uid: '52', flowJob: 'flow-job-img-1', scale: '1080p' })
  assert.equal(audioPoolSelects, 0)

  await assert.rejects(
    wrapped.run('52', { kind: 'upscale', sourceId, scale: '1080p' }, {}, new AbortController().signal),
    { message: 'MISSING_VIDEO' },
  )
  await assert.rejects(
    wrapped.run(
      '4',
      { kind: 'upscale', sourceId, scale: '1080p' },
      { flowJob: 'flow-job-img-1' },
      new AbortController().signal,
    ),
    { message: 'CREATIVE_DISABLED' },
  )

  const vidId = randomUUID()
  const imgId = randomUUID()
  const inputs = await creativeInputs(
    {
      query: async () => ({
        rows: [
          { id: vidId, mime: 'video/mp4', observed_ms: 5000, label: 'Flow视频', job: 'fj-vid', type: 'shot_video' },
          { id: imgId, mime: 'image/png', observed_ms: null, label: 'Flow图片', job: 'fj-img', type: 'shot_frame' },
        ],
      }),
    } as unknown as Parameters<typeof creativeInputs>[0],
    wrapped,
    randomUUID(),
    '52',
    shotId,
  )
  assert.deepEqual(inputs.video, [vidId, imgId])

  poolOnline = false
  assert.equal(personal.capabilities('3').upscale, false)
  assert.equal(wrapped.capabilities('52').upscale, false)
  assert.equal(wrapped.capabilities('52').sharedUpscale, undefined)
  await assert.rejects(
    wrapped.run(
      '52',
      { kind: 'upscale', sourceId, scale: '1080p' },
      { flowJob: 'flow-job-img-1' },
      new AbortController().signal,
    ),
    { message: 'CREATIVE_DISABLED' },
  )
})

test('OCV5-1601: reserveAudio removes 24h 10/60 quota caps while preserving count validation, concurrency guard and event logging', async () => {
  const { reserveAudio } = await import('../orchestrator/googleAudio.js')
  let state = { mine: 120, total: 500, pending: 0 }
  const inserted: Array<{ uid: string; count: number }> = []
  const client = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 }
      if (sql.includes('FROM rate_limit_events')) return { rows: [{ ...state }], rowCount: 1 }
      if (sql.startsWith('INSERT INTO rate_limit_events')) {
        inserted.push({ uid: String(params[0]), count: Number(params[1]) })
        return { rows: [], rowCount: Number(params[1]) }
      }
      throw new Error(`unexpected sql: ${sql}`)
    },
  } as unknown as Parameters<typeof reserveAudio>[0]

  await assert.rejects(reserveAudio(client, '42', 0), { status: 400, code: 'BAD_REQUEST' })
  await assert.rejects(reserveAudio(client, '42', -2), { status: 400, code: 'BAD_REQUEST' })

  await reserveAudio(client, '42', 3)
  assert.deepEqual(inserted, [{ uid: '42', count: 3 }])

  state = { mine: 120, total: 500, pending: 23 }
  await reserveAudio(client, '42', 1)
  assert.equal(inserted.length, 2)

  state = { mine: 120, total: 500, pending: 24 }
  await assert.rejects(reserveAudio(client, '42', 1), { status: 429, code: 'STUDIO_AUDIO_BUSY' })
  assert.equal(inserted.length, 2)
})

test('creative dialogue preflight reports field and limits without leaking input', () => {
  const input = { job: { ...dialogue, style: 'x'.repeat(121) }, requestId: randomUUID(), confirmed: true }
  const parsed = creativeRequest.safeParse(input)
  assert.ok(!parsed.success)
  const msg = creativeInputHint(input, parsed.error.issues[0])
  assert.match(msg, /job[.]style.*121.*120.*未提交生成.*未扣费/)
  assert.doesNotMatch(msg, /xxx/)
})
