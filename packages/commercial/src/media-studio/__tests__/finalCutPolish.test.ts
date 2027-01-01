import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Pool } from 'pg'

import type { ComposeRunnerLike } from '../orchestrator/compose.js'
import { polishPreservesAudio } from '../workflow/composeCutPlan.js'
import { verifyComposedFinalCut } from '../workflow/editorAgent.js'
import type { TimelineAudioTrack } from '../workflow/types.js'

const clipMap = [
  { clipId: 'opening', nodeId: 'same', inSec: 2, outSec: 5, startSec: 0, endSec: 3 },
  { clipId: 'return', nodeId: 'same', inSec: 2, outSec: 5, startSec: 3, endSec: 6 },
  { clipId: 'tail', nodeId: 'last', inSec: 0, outSec: 1, startSec: 6, endSec: 7 },
]
const timeline = {
  revisionId: 'current', editedBy: 'editor_agent',
  clips: clipMap.map((c, i) => ({
    id: c.clipId, nodeId: c.nodeId, takeId: `take-${i}`, inSec: c.inSec, outSec: c.outSec, durationSec: 5,
  })),
}

async function reviewer(t: TestContext, streams = [{ codec_type: 'video', duration: 7 }]) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-polish-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const finalVideoPath = join(dir, 'final.mp4')
  await writeFile(finalVideoPath, 'local fixture')
  const compose: ComposeRunnerLike = {
    configured: () => true,
    prepare: async job => {
      const inDir = join(dir, job)
      await mkdir(inDir)
      return { inDir, outDir: inDir }
    },
    run: async (_job, op) => {
      if (op.op === 'review_proxy') return { outputs: [{ name: 'review.mp4', path: finalVideoPath, bytes: 13 }] }
      assert.equal(op.op, 'probe')
      return { outputs: [], stdoutJson: { format: { duration: 7 }, streams } }
    },
    cleanup: async () => {},
  }
  return async (trims: unknown[], patch: Record<string, unknown> = {}, map = clipMap, renderedSourceAudio?: boolean) => {
    const result = await verifyComposedFinalCut({
      pool: { query: async () => ({ rows: [{ debited: '3' }] }) } as unknown as Pool,
      compose, userId: '1', projectId: 'local-test', modelId: 'antigravity-gemini-4-neon',
      finalVideoPath, durationSec: 7, settings: { workflowTimeline: { ...timeline, ...patch } }, clipMap: map, renderedSourceAudio,
      grok: async input => ({
        text: JSON.stringify({ verdict: 'fail', summary: '局部黑帧', issues: ['镜头边缘有黑帧'], suggestedClipTrims: trims }),
        requestId: input.requestId, model: input.model!,
        usage: { input_tokens: 10, output_tokens: 10, reasoning_output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      }),
    })
    assert.equal(result.verdict, 'fail')
    assert.deepEqual(result.issues, ['镜头边缘有黑帧'])
    assert.equal(result.costCredits, 3n)
    return result.suggestedClipTrims
  }
}

test('repeated source: resolve the specific occurrence, revision, take and film-time evidence, never the first matching node', async t => {
  const review = await reviewer(t)
  const valid = { clipId: 'return', nodeId: 'same', takeId: 'take-1', revisionId: 'current', issueAtSec: 3.1, inSec: 2.3 }
  assert.deepEqual((await review([valid]))?.map(c => [c.clipIndex, c.inSec]), [[1, 2.3]])
  for (const bad of [
    { clipIndex: 0 }, { takeId: 'take-0' }, { revisionId: 'old' }, { issueAtSec: 0.1 },
    { issueAtSec: 4 }, { issueAtSec: '3.1' }, { confidence: 'low' },
  ]) assert.equal(await review([{ ...valid, ...bad }]), undefined, JSON.stringify(bad))
  assert.equal(await review([{ nodeId: 'same', inSec: 2.3 }]), undefined)
  assert.equal(await review([{ clipIndex: -1, nodeId: 'last', inSec: 0.2 }]), undefined)
  assert.equal(await review([{ clipIndex: 2, clipId: 'opening', inSec: 0.2 }]), undefined)
  assert.equal(await review([{ clipIndex: 2, nodeId: null, inSec: 0.2 }]), undefined)
})

test('reject unsafe trims without losing an independent good suggestion; never let the renderer extend a 0.49s selection', async t => {
  const review = await reviewer(t)
  assert.equal(await review([{ clipIndex: 2, issueAtSec: 6.1, inSec: 0.51, outSec: 1 }]), undefined)
  assert.equal(await review([{ clipIndex: 1, issueAtSec: 5.8, outSec: 2.49 }]), undefined)
  assert.equal(await review([{ clipIndex: 0, issueAtSec: 0.1, inSec: 1.8 }]), undefined)
  assert.equal(await review([{ clipIndex: 1, issueAtSec: 3.1, inSec: 3.1 }]), undefined, 'large edits remain advisory')
  assert.equal(await review([{ clipIndex: 2, inSec: 0.2, outSec: 0.9, issueAtSec: 6.1 }]), undefined)
  assert.deepEqual((await review([{ clipIndex: 2, outSec: 0.9, issueAtSec: 6.95, confidence: 'high' }]))?.map(c => c.outSec), [0.9])
  assert.equal(await review([{ clipIndex: 1, issueAtSec: 3.1, inSec: 2.3 }], { editedBy: 'user' }), undefined)
  assert.deepEqual((await review([
    { clipIndex: 0, issueAtSec: 0.1, inSec: 2.4 }, { clipIndex: 0, issueAtSec: 2.95, outSec: 4.9 }, { nodeId: 'last', issueAtSec: 6.8, outSec: 0.5 },
  ]))?.map(c => [c.clipIndex, c.outSec]), [[2, 0.5]])
})

test('a local fix cannot double-apply seam trim, misattribute a dissolve or shorten transitions throughout the cut', async t => {
  const review = await reviewer(t)
  const seam = clipMap.map((c, i) => i === 1 ? { ...c, inSec: 2.08, startSec: 3.08 } : c)
  assert.equal(await review([{ clipIndex: 1, issueAtSec: 3.1, inSec: 2.3 }], {}, seam), undefined)
  const relay = [
    { clipId: 'clip-a', nodeId: 'a', inSec: 0, outSec: 3, startSec: 0, endSec: 3 },
    { clipId: 'clip-b', nodeId: 'b', inSec: 0.08, outSec: 4, startSec: 3, endSec: 6.92 },
  ]
  assert.equal(await review([{ clipIndex: 1, issueAtSec: 3.05, inSec: 0.25 }], { clips: [] }, relay), undefined)
  assert.equal((await review([{ clipIndex: 0, issueAtSec: 0.05, inSec: 0.25 }], { clips: [] }, relay))?.length, 1)
  const fade = clipMap.map((c, i) => i === 0 ? c : { ...c, startSec: c.startSec - 0.35, endSec: c.endSec - 0.35 })
  assert.equal(await review([{ clipIndex: 1, inSec: 2.3, issueAtSec: 2.8 }], {}, fade), undefined)
  assert.equal(await review([{ clipIndex: 2, issueAtSec: 6.5, outSec: 0.5 }], {}, fade), undefined)
})

test('check cumulative shortening against audible trimmed dialogue; clip-anchored voices follow their own clip', async t => {
  const review = await reviewer(t)
  const voice: TimelineAudioTrack = {
    id: 'line', kind: 'voice', label: '最后一句', gain: 1, durationSec: 4, inSec: 1, outSec: 1.7, startSec: 6,
  }
  const cuts = [{ clipIndex: 0, issueAtSec: 0.1, inSec: 2.2 }, { clipIndex: 1, issueAtSec: 5.95, outSec: 4.8 }]
  const check = (extra: Partial<TimelineAudioTrack>) => review(cuts, { audioTracks: [{ ...voice, ...extra }] })
  assert.equal(await check({}), undefined, '6.7s voice exceeds 6.6s cut')
  assert.equal((await check({ muted: true }))?.length, 2)
  assert.equal((await check({ outSec: 1.6 }))?.length, 2)
  assert.equal((await check({ clipId: 'tail', clipOffsetSec: 0 }))?.length, 2)
})

test('container length is not video coverage; preserve retained production audio when it was not inspected', async t => {
  const trims = [{ clipIndex: 2, issueAtSec: 6.05, inSec: 0.2 }]
  const audioOnly = await reviewer(t, [{ codec_type: 'audio', duration: 7 }])
  assert.equal(await audioOnly(trims), undefined)
  const silent = await reviewer(t)
  assert.equal(await silent(trims, { keepVideoAudio: true }), undefined)
  assert.equal(await silent(trims, {}, clipMap, true), undefined, 'original sound enabled via node config')
  assert.equal(await silent([{ clipIndex: 2, inSec: 0.2 }]), undefined, 'no film-time evidence')
  assert.equal((await silent(trims, { keepVideoAudio: false }))?.length, 1)
})

test('direct narration edges use the recomputed start and actual source duration, not a saved-track assumption', () => {
  const spec = { width: 1280, height: 720, fps: 24 as const, clips: [], voice: [{ file: 'a0.mp3', startSec: 2.5 }] }
  const plan = { spec, files: { 'a0.mp3': 'line' }, expectedSec: 3.45 }
  const check = (durationMs: number | null) => polishPreservesAudio(plan, [
    { blobSha: 'other', durationMs: 10 }, { blobSha: 'line', durationMs },
  ])
  assert.equal(check(1100), false)
  assert.equal(check(null), false)
  assert.equal(check(950), true)
  assert.equal(check(951), false)
})
