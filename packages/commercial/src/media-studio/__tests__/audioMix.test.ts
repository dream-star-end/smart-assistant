import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { planCut, prepareCut } from '../workflow/composeCutPlan.js'
import { planMaster } from '../workflow/externalMaster.js'
import { type ComposeSpec, ComposeSpecError, buildCommand } from '../compose/spec.js'
import { validateCutShape } from '../workflow/cutRevisions.js'
import { normalizeTimeline } from '../workflow/store.js'
import type { WorkflowNode, WorkflowTimeline } from '../workflow/types.js'

const base: ComposeSpec = { width: 128, height: 72, fps: 24, clips: [{ file: 'v.mp4', inSec: 0, outSec: 5 }] }
const gainKeyframes = [{ atSec: 0, gainDb: -3 }, { atSec: 2.5, gainDb: -12 }]
const effects = [{ type: 'highpass', hz: 120 }, { type: 'compressor', thresholdDb: -14, ratio: 3 }]
const duck = { attackMs: 15, releaseMs: 120 }

test('editing and reloading keeps the ordered chain, envelope and sidechain', () => {
  const saved = normalizeTimeline({ audioTracks: [{ kind: 'sfx', gainKeyframes, effects, duck, duckDb: 8, ducking: true }] })
  validateCutShape(saved)
  const track = normalizeTimeline(saved).audioTracks[0]!
  assert.deepEqual(track.gainKeyframes, gainKeyframes)
  assert.deepEqual(track.effects, effects)
  assert.deepEqual(track.duck, duck)
  assert.equal(track.duckDb, 8)
  const { argv } = buildCommand({ op: 'compose', spec: {
    ...base, music: { file: 'score.mp3', ...{ gainKeyframes, effects: track.effects } },
    voice: [{ file: 'amb.wav', bed: true, startSec: 1, duckDb: 8 }],
  } })
  const graph = argv[argv.indexOf('-filter_complex') + 1]!
  assert.doesNotMatch(graph, /sidechaincompress|\[vox\]/)
  assert.match(graph, /highpass=f=120,acompressor=.*volume='pow.*:eval=frame/)
})

test('unsafe or ambiguous automation fails at both save and sandbox, never silently dropped', () => {
  for (const invalid of [
    { effects: [{ type: 'highpass', hz: '200;volume=3' }] },
    { effects: [{ type: 'echo' }] },
    { effects: [{ type: 'lowpass', hz: 900, extra: true }] },
    { effects: [{ type: 'compressor', ratio: 40, thresholdDb: -10 }] },
    { effects: Array(7).fill(effects[0]) },
    { gainKeyframes: [{ atSec: -1, gainDb: 0 }] },
    { gainKeyframes: [{ atSec: 0, gainDb: Number.NaN }] },
    { gainKeyframes: [{ atSec: 0, gainDb: 0 }, { atSec: 0.0001, gainDb: 5 }] },
    { gainKeyframes: Array.from({ length: 33 }, (_, atSec) => ({ atSec, gainDb: 0 })) },
    { duck: { attackMs: '20' } }, { duckDb: 31 },
  ]) {
    assert.throws(() => validateCutShape({ clips: [], audioTracks: [invalid] } as unknown as WorkflowTimeline), /第 1 条音轨/)
    for (const extra of [{ voice: [{ file: 'a.wav', startSec: 0, ...invalid }] }, { music: { file: 'b.wav', ...invalid } }]) {
      assert.throws(() => buildCommand({ op: 'compose', spec: { ...base, ...extra } as ComposeSpec }), ComposeSpecError)
    }
  }
})

test('editable master reuses one upload for picture and independent ambience, replacing only one line preserves automation', async () => {
  const upload = randomUUID()
  const masterAssetId = randomUUID()
  const previousId = randomUUID()
  const source = { id: upload, name: 'shot', mime: 'video/mp4', blob_sha: '1'.repeat(64) }
  const assets = [source, { ...source, id: masterAssetId, blob_sha: '2'.repeat(64) },
    { ...source, id: previousId, mime: 'audio/wav', blob_sha: '3'.repeat(64) }]
  const db = {
    query: async (sql: string) => ({ rows: sql.includes('FROM studio_assets') ? assets : [] }),
  } as unknown as Parameters<typeof planMaster>[0]
  const raw = {
    clips: [{ id: 'shot', assetId: upload, inSec: 1, outSec: 5, durationSec: 5 }],
    audioTracks: [
      { id: 'ambience', kind: 'sfx', assetId: upload, durationSec: 5, startSec: 0.4, inSec: 0, outSec: 3, ducking: true, duckDb: 6 },
      { id: 'line', kind: 'voice', assetId: previousId, durationSec: 5, startSec: 0.5, inSec: 2.2, outSec: 3, effects, gainKeyframes },
    ],
    keepVideoAudio: false, subtitles: 'none', resolution: '1080p',
  } as unknown as WorkflowTimeline
  validateCutShape(raw)
  const { patch } = await planMaster(db, 'project', '3', new Map(), raw, { masterAssetId })
  assert.equal(patch.upsertEdges.filter(e => e.sourcePort === 'video').length, 1)
  const timeline = normalizeTimeline(patch.timeline)
  assert.equal(timeline.audioTracks[0]!.nodeId, timeline.clips[0]!.nodeId)
  const input = {
    node: { id: timeline.composeNodeId!, config: { transition: 'cut' } },
    projectAspect: '9:16' as const, projectSettings: { workflowTimeline: timeline },
    nodes: patch.upsertNodes as unknown as WorkflowNode[], edges: [],
    inputs: { videos: [], audios: [], cues: [] },
  }
  const original = planCut(input, prepareCut(input), new Map())
  assert.equal(original.spec.voice?.[0]?.file, original.spec.clips[0]!.file)
  assert.equal(original.spec.voice?.[0]?.duckDb, 6)
  assert.equal(original.spec.voice?.[1]?.inSec, 2.2)
  const takeId = randomUUID()
  timeline.audioTracks[1] = {
    ...timeline.audioTracks[1]!, nodeId: randomUUID(), takeId, durationSec: 0.4, inSec: undefined, outSec: undefined,
  }
  const changed = planCut(input, prepareCut(input), new Map([[takeId, '4'.repeat(64)]]))
  assert.deepEqual(changed.spec.clips, original.spec.clips)
  assert.deepEqual(changed.spec.voice?.[0], original.spec.voice?.[0])
  assert.equal(changed.spec.voice?.[1]?.durationSec, 0.4)
  assert.deepEqual(changed.spec.voice?.[1]?.effects, effects)
  assert.deepEqual(changed.spec.voice?.[1]?.gainKeyframes, gainKeyframes)
  assert.equal(changed.files[changed.spec.voice![1]!.file], '4'.repeat(64))
  assert.ok(buildCommand({ op: 'compose', spec: changed.spec }).argv.includes('-vn'))
})
