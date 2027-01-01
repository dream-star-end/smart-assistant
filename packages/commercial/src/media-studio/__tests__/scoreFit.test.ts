import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { type ComposeSpec, type MusicEdit, buildCommand } from '../compose/spec.js'

const cut: ComposeSpec = {
  width: 128,
  height: 72,
  fps: 24,
  clips: [
    { file: 'a.mp4', inSec: 0, outSec: 3.25 },
    { file: 'b.mp4', inSec: 0, outSec: 3.25, seam: 'fade' },
  ],
  transitions: { kind: 'fade', durSec: 0.5 },
}
function graph(edit?: MusicEdit, narration = false) {
  const spec: ComposeSpec = {
    ...cut,
    ...(edit ? { music: { file: 'm.wav', ...edit } } : {}),
    ...(narration ? { voice: [{ file: 'v.wav', startSec: 2 }] } : {}),
  }
  const { argv } = buildCommand({ op: 'compose', spec })
  return argv[argv.indexOf('-filter_complex') + 1]!
}

test('auto music follows the overlapped film clock; no music means no new audio path', () => {
  const g = graph({ fadeOutSec: 1.5 })
  assert.match(g, /acrossfade=d=0\.1:.*aloop=loop=60:start=4800:size=288000/)
  assert.match(g, /atrim=end=6,volume=-8dB,afade=t=in:st=0:d=1,afade=t=out:st=4\.5:d=1\.5/)
  assert.doesNotMatch(g, /sidechaincompress|apad\[/)
  assert.doesNotMatch(graph(), /\[mus|\[aout|aloop/)
  assert.doesNotMatch(graph(undefined, true), /\[mus|sidechaincompress|aloop/)
})

test('manual placements never restart, shift earlier, or fade after source out', () => {
  const trim = graph({ startSec: 2, inSec: 0.5, outSec: 1.7 })
  assert.doesNotMatch(trim, /aloop|acrossfade/)
  assert.match(trim, /atrim=end=1\.2,afade=t=in:st=0:d=0\.6,afade=t=out:st=0\.6:d=0\.6,adelay=2000/)
  assert.match(graph({ startSec: 5.9 }), /atrim=end=0\.1,.*adelay=5900\|5900,apad=whole_dur=6/)
  assert.match(graph({ startSec: 7 }), /atrim=end=0,adelay=6000\|6000,apad=whole_dur=6/)
  assert.doesNotMatch(graph({ endSec: 3, fadeInSec: 0, fadeOutSec: 0 }), /afade|aloop/)
  assert.doesNotMatch(
    graph({ fadeInSec: 0, fadeOutSec: 0, duckDb: 0 }, true),
    /afade|sidechaincompress/,
  )
})

// Measure one frequency in a 50 ms window so the 960 Hz key can't mask the 400 Hz bed.
function magnitude(pcm: Buffer, at: number, hz = 400) {
  let x = 0
  let y = 0
  for (let i = 0; i < 400; i++) {
    const sample = pcm.readInt16LE(2 * (Math.round(at * 8000) + i))
    const phase = (2 * Math.PI * hz * i) / 8000
    x += sample * Math.cos(phase)
    y += sample * Math.sin(phase)
  }
  return Math.hypot(x, y) / 200
}

// A runner can have Docker (the PG/Redis fixtures) but no host ffmpeg.
// Build the existing Studio sandbox once for this test, never tag or publish it.
// Local runs without ffmpeg may supply an already-built image by immutable ID.
function mixRenderer(): [string, ...string[]] {
  const probe = spawnSync('ffmpeg', ['-version'], { timeout: 5000 })
  if ((probe.error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
    assert.ifError(probe.error)
    assert.equal(probe.status, 0, probe.stderr.toString())
    return ['ffmpeg']
  }
  let image = process.env.OC_STUDIO_FFMPEG_IMAGE_ID
  if (!image && process.env.CI === 'true') {
    const context = fileURLToPath(new URL('../../../media-studio/ffmpeg/', import.meta.url))
    // Cold image export can take 150s. Leave the shard's 240s idle watchdog intact.
    image = execFileSync('docker', ['build', '--quiet', context], {
      encoding: 'utf8', timeout: 190000,
    }).trim()
  }
  assert.ok(image, 'Install ffmpeg or supply the Studio sandbox OC_STUDIO_FFMPEG_IMAGE_ID')
  assert.match(image, /^sha256:[a-f0-9]{64}$/)
  return [
    'docker', 'run', '--rm', '--pull=never', '--network=none', '--read-only',
    '--user=1000:1000', '--cap-drop=ALL', '--security-opt=no-new-privileges', image, 'ffmpeg',
  ]
}

test('FFmpeg: decoded short source loops through the cut, fades, ducks and recovers', () => {
  const [program, ...prefix] = mixRenderer()
  // Synthetic test tones only. Run the actual compose graph (including loudnorm), tap pre-AAC PCM.
  function render(edit: MusicEdit, narration: boolean) {
    const inputs = [
      'color=blue:size=128x72:rate=24:duration=3.25',
      'color=black:size=128x72:rate=24:duration=3.25',
      ...(narration ? ['sine=frequency=960:duration=1:sample_rate=32000,volume=3'] : []),
      'sine=frequency=400:duration=1.2:sample_rate=44100',
    ]
    const result = spawnSync(
      program,
      [
        ...prefix,
        '-nostdin',
        '-loglevel',
        'error',
        '-filter_complex_threads',
        '2',
        ...inputs.flatMap((source) => ['-f', 'lavfi', '-i', source]),
        '-filter_complex',
        graph({ fadeInSec: 0.4, fadeOutSec: 0.5, ...edit }, narration),
        '-map',
        '[vcat]',
        '-f',
        'null',
        '-',
        '-map',
        '[aout]',
        '-ac',
        '1',
        '-ar',
        '8000',
        '-f',
        's16le',
        '-',
      ],
      { timeout: 15000 },
    )
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr.toString())
    assert.equal(result.stdout.length, 6 * 8000 * 2)
    return result.stdout
  }

  const solo = render({}, false)
  const body = magnitude(solo, 0.9)
  assert.ok(body > 100)
  assert.ok(magnitude(solo, 0.01) < body / 5)
  for (const seam of [1.15, 2.25, 3.35, 4.45, 5.4]) assert.ok(magnitude(solo, seam) > body / 2)
  assert.ok(magnitude(solo, 5.94) < body / 5)

  const ducked = render({ duckDb: 12 }, true)
  const bypass = render({ duckDb: 0 }, true)
  const ratio = magnitude(ducked, 2.35) / magnitude(bypass, 2.35)
  assert.ok(ratio > 0.23 && ratio < 0.45, `12 dB duck: ${ratio}`)
  assert.ok(magnitude(ducked, 2.35, 960) > 0.9 * magnitude(bypass, 2.35, 960))
  assert.ok(magnitude(ducked, 4) > 0.85 * magnitude(bypass, 4))

  const manual = render({ outSec: 1.2 }, false)
  assert.ok(magnitude(manual, 0.6) > 100)
  assert.ok(magnitude(manual, 1.14) < magnitude(manual, 0.6) / 5)
  assert.equal(magnitude(manual, 4), 0)
})

test('FFmpeg: source trim precedes gain automation; only dialogue ducks both ambience and score', () => {
  const [program, ...prefix] = mixRenderer()
  const spec: ComposeSpec = {
    ...cut,
    voice: [
      { file: 'v.wav', startSec: 2, effects: [
        { type: 'highpass', hz: 160 }, { type: 'lowpass', hz: 3600 },
        { type: 'compressor', thresholdDb: -14, ratio: 2 },
      ] },
      { file: 'rain.wav', bed: true, inSec: 1, outSec: 6.5, startSec: 0.5, duckDb: 15,
        duck: { attackMs: 8, releaseMs: 120 }, gainKeyframes: [
          { atSec: 0, gainDb: -20 }, { atSec: 0.6, gainDb: -20 },
          { atSec: 1, gainDb: 0 }, { atSec: 4, gainDb: 0 },
        ] },
    ],
    music: { file: 'score.wav', duckDb: 12, fadeInSec: 0, fadeOutSec: 0 },
  }
  const { argv } = buildCommand({ op: 'compose', spec })
  const inputs = [
    'color=blue:size=128x72:rate=24:duration=3.25',
    'color=black:size=128x72:rate=24:duration=3.25',
    'sine=frequency=960:duration=1:sample_rate=32000,volume=3',
    'sine=frequency=600:duration=7:sample_rate=44100',
    'sine=frequency=400:duration=7:sample_rate=48000',
  ]
  const result = spawnSync(program, [
    ...prefix, '-nostdin', '-loglevel', 'error', '-filter_complex_threads', '2',
    ...inputs.flatMap(source => ['-f', 'lavfi', '-i', source]),
    '-filter_complex', argv[argv.indexOf('-filter_complex') + 1]!,
    '-map', '[vcat]', '-f', 'null', '-', '-map', '[aout]', '-ac', '1', '-ar', '8000', '-f', 's16le', '-',
  ], { timeout: 15000 })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stderr.toString())
  const pcm = result.stdout
  assert.equal(pcm.length, 6 * 8000 * 2)
  const bed = magnitude(pcm, 1.7, 600)
  assert.ok(bed > 100)
  assert.ok(magnitude(pcm, 0.2, 600) < bed * 0.01)
  assert.ok(magnitude(pcm, 0.8, 600) < bed * 0.16)
  assert.ok(magnitude(pcm, 1.3, 600) > bed * 0.18 && magnitude(pcm, 1.3, 600) < bed * 0.55)
  assert.ok(magnitude(pcm, 2.5, 960) > 100)
  for (const hz of [400, 600]) {
    const pre = magnitude(pcm, 1.7, hz)
    assert.ok(magnitude(pcm, 2.5, hz) < pre * 0.45)
    assert.ok(magnitude(pcm, 4.4, hz) > pre * 0.72)
  }
  assert.ok(magnitude(pcm, 1.7) > magnitude(pcm, 0.2) * 0.8, 'ambience cannot key music')
})
