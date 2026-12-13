import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { buildComposeJob } from '../orchestrator/composeJob.js'
import { creativeJob, creativeRequest, parseTranscript } from '../orchestrator/creativeContract.js'
import {
  GCLI_DRIVER,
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
if 'stt' in a: d["audio"]=pathlib.Path(a[a.index('stt')+1]).read_text()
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
  assert.equal(invoke({ kind: 'captions' }).audio, 'wav')
})
