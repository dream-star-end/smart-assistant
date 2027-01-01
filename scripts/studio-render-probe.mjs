import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
// Run from the repository root: node --import tsx scripts/studio-render-probe.mjs
// No providers or user files. Keep the per-render plan, decoded timing and media in a new private folder.
import { tmpdir } from 'node:os'
import path from 'node:path'
const dir = mkdtempSync(path.join(tmpdir(), 'studio-render-'))
console.log('Local probe:', dir)
const src = `${process.cwd()}/packages/commercial/src/media-studio/`
const { planCut, prepareCut } = await import(`${src}workflow/composeCutPlan.ts`)
const { buildCommand } = await import(`${src}compose/spec.ts`)
const { studioTiming, studioAudioSchedule } = await import(
  `${process.cwd()}/packages/protocol/src/studioTiming.ts`
)
const call = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', timeout: 120000 })
for (const color of ['red', 'blue'])
  if (!existsSync(`${dir}/${color}.mp4`)) {
    call('ffmpeg', [
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=320x180:r=24:d=5`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=5',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-c:a',
      'aac',
      `${dir}/${color}.mp4`,
    ])
  }
// A short, non-musical sync pulse at each voice origin. Check the actual AAC
// rather than treating the planned mix timestamps as evidence of audio.
const samples = Buffer.alloc(48000 * 2 * 2)
for (let i = 0; i < 4800; ++i) samples.writeInt16LE(i % 48 < 24 ? 9000 : -9000, i * 2)
execFileSync(
  'ffmpeg',
  ['-loglevel', 'error', '-f', 's16le', '-ar', '48000', '-ac', '1', '-i', 'pipe:0', `${dir}/v.wav`],
  { input: samples, timeout: 30000 },
)
const videos = ['red', 'blue'].map((nodeId) => ({
  nodeId,
  nodeKind: 'gen_video',
  durationMs: 5000,
  blobSha: `${nodeId}.mp4`,
  hasAudio: true,
}))
const audios = ['v1', 'v2'].map((nodeId) => ({
  nodeId,
  nodeKind: 'gen_tts',
  durationMs: 2000,
  blobSha: 'v.wav',
  mime: 'audio/wav',
}))
const config = { resolution: '720p', transition: 'auto', transitionDurSec: 0.35, subtitles: 'none' }
const common = {
  node: { id: 'cut', config },
  nodes: [],
  edges: [{ sourceNodeId: 'red', targetNodeId: 'stt', targetPort: 'video' }],
  projectAspect: '16:9',
  inputs: {
    videos,
    audios,
    cues: [],
    cueGroups: [
      {
        nodeId: 'stt',
        cues: [
          { startSec: 0.1, endSec: 0.6, text: 'removed' },
          { startSec: 2, endSec: 3, text: 'kept' },
        ],
      },
    ],
  },
}
const summary = []
function render(name, timeline, configOverride = {}) {
  const req = {
    ...common,
    projectSettings: { workflowTimeline: timeline },
    node: { id: 'cut', config: { ...config, ...configOverride } },
  }
  const plan = planCut(req, prepareCut(req), new Map())
  if (plan.request.keepVideoAudio) {
    plan.spec.clipAudioGainDb = plan.clipAudioGainDb
    for (const c of plan.spec.clips) c.hasAudio = true
  }
  const work = path.join(dir, name)
  mkdirSync(work, { recursive: true })
  for (const [name, source] of Object.entries(plan.files))
    copyFileSync(path.join(dir, source), path.join(work, name))
  for (const [name, text] of Object.entries(plan.texts)) writeFileSync(path.join(work, name), text)
  if (plan.srt) writeFileSync(path.join(work, 'subs.srt'), plan.srt)
  const [cmd, ...args] = buildCommand({ op: 'compose', spec: plan.spec }).argv.map((a) =>
    a.replaceAll('/work/in', work).replaceAll('/work/out', work),
  )
  writeFileSync(path.join(work, 'decision.json'), JSON.stringify({ plan, args }, null, 2))
  call(cmd, args)
  const file = path.join(work, 'final.mp4')
  const qa = JSON.parse(
    call('ffprobe', [
      '-loglevel',
      'error',
      '-show_entries',
      'stream=codec_type,width,height,nb_frames:format=duration',
      '-of',
      'json',
      file,
    ]),
  )
  const video = qa.streams.find((s) => s.codec_type === 'video')
  const hasAudio = qa.streams.some((s) => s.codec_type === 'audio')
  const row = {
    name,
    expected: plan.expectedSec,
    measured: +qa.format.duration,
    frames: video.nb_frames,
    audio: hasAudio,
    starts: plan.spec.voice?.map((v) => v.startSec),
    width: video.width,
    height: video.height,
    srt: !!plan.srt,
    burn: !!plan.spec.subtitles,
  }
  if (name.startsWith('T01-')) {
    const pcm = execFileSync(
      'ffmpeg',
      [
        '-loglevel',
        'error',
        '-i',
        file,
        '-map',
        '0:a:0',
        '-ac',
        '1',
        '-ar',
        '48000',
        '-f',
        's16le',
        'pipe:1',
      ],
      { maxBuffer: 2 * 1024 * 1024, timeout: 30000 },
    )
    const onsets = []
    let last = -48000
    for (let i = 0; i < pcm.length / 2; i++) {
      if (Math.abs(pcm.readInt16LE(i * 2)) < 400) continue
      if (i - last > 4800) onsets.push(i / 48000)
      last = i
    }
    row.decodedStarts = onsets
    assert.equal(onsets.length, 2)
    for (const [i, want] of [0.15, 4.8].entries())
      assert.ok(Math.abs(onsets[i] - want) <= 0.05, `audio sync ${name}: ${onsets}`)
  }
  console.log(JSON.stringify(row))
  summary.push(row)
  writeFileSync(`${dir}/probe.json`, JSON.stringify(summary, null, 2))
  assert.ok(Math.abs(row.expected - row.measured) <= 1 / 24 + 0.002)
  assert.equal(row.width, plan.spec.width)
  assert.equal(row.height, plan.spec.height)
  return { plan, row, file }
}
const raw = videos.map((v) => ({
  id: `clip-${v.nodeId}`,
  nodeId: v.nodeId,
  blobSha: v.blobSha,
  inSec: 0,
  outSec: 5,
  durationSec: 5,
}))
const clock = studioTiming(raw, config, [], [], 'auto')
const clips = raw.map((v, i) => ({ ...v, transition: clock.spans[i].seam }))
const times = studioAudioSchedule(
  clock.spans.map((s, i) => ({ clipId: clips[i].id, startSec: s.startSec })),
  audios.map((a) => ({ kind: 'voice', durationSec: a.durationMs / 1000 })),
)
const audioTracks = audios.map((v, i) => ({
  id: v.nodeId,
  nodeId: v.nodeId,
  kind: 'voice',
  durationSec: 2,
  ...times[i],
  gain: 1,
}))
const timeline = {
  clips,
  audioTracks,
  clipMode: 'manual',
  audioMode: 'manual',
  exportMode: 'timeline',
  keepVideoAudio: false,
  resolution: '720p',
  subtitles: 'none',
}
const a = render('T01-direct', {})
const b = render('T01-reexport', timeline)
assert.deepEqual(a.row.starts, [0.15, 4.8])
assert.deepEqual(a.row.starts, b.row.starts)
assert.equal(a.row.expected, 9.65)
assert.equal(readFileSync(a.file).equals(readFileSync(b.file)), true)
for (const [name, t, expect] of [
  ['empty', { ...timeline, audioTracks: [] }, false],
  ['mute', { ...timeline, audioTracks: audioTracks.map((t) => ({ ...t, muted: true })) }, false],
  ['source', { ...timeline, keepVideoAudio: true, audioTracks: [] }, true],
]) {
  const r = render(`T02-${name}`, t)
  assert.equal(r.row.audio, expect)
}
const repeat = {
  ...timeline,
  clips: [
    { ...clips[0], id: '1', inSec: 1, outSec: 3 },
    { ...clips[0], id: '2', inSec: 1.5, outSec: 4 },
  ],
  audioTracks: [],
  subtitles: 'srt',
}
const c = render('T03-repeat', repeat)
assert.doesNotMatch(c.plan.srt, /removed/)
assert.match(c.plan.srt, /00:00:01,000 --> 00:00:02,000/)
assert.match(c.plan.srt, /00:00:02,500 --> 00:00:03,500/)
const vert = {
  ...timeline,
  clips: [{ ...clips[0], outSec: 1 }],
  audioTracks: [],
  resolution: 'vertical',
}
const files = {}
for (const subs of ['none', 'burn', 'srt']) {
  const t = render(`T04-editor-${subs}`, { ...vert, subtitles: subs })
  const canvas = render(
    `T04-canvas-${subs}`,
    { ...vert, exportMode: undefined, resolution: '720p', subtitles: 'burn' },
    { resolution: 'vertical', subtitles: subs },
  )
  assert.equal(t.row.width, 1080)
  assert.equal(t.row.height, 1920)
  const content = readFileSync(t.file)
  assert.equal(content.equals(readFileSync(canvas.file)), true)
  files[subs] = content
  assert.equal(t.row.burn, subs === 'burn')
  assert.equal(t.row.srt, subs === 'srt')
}
assert.equal(files.none.equals(files.srt), true)
assert.equal(files.burn.equals(files.none), false)
console.log('OK')
