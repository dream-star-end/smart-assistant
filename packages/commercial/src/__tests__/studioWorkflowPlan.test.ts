import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { planCut, prepareCut } from '../media-studio/workflow/composeCutPlan.js'
import { speechRequest, videoRequest, type CollectedInputs, type UpstreamMediaItem } from '../media-studio/workflow/nodeRequests.js'
import type { WorkflowNode } from '../media-studio/workflow/types.js'

function node(id: string, kind: WorkflowNode['kind'], config: WorkflowNode['config'] = {}): WorkflowNode {
  return {
    id, kind, config, projectId: 'p', label: id, status: 'succeeded', stale: false,
    position: { x: 0, y: 0 }, activeTakeId: null, outputData: null, lastError: null,
    progress: 100, progressLabel: '', groupId: null, createdAt: '', updatedAt: '',
  }
}

function media(nodeId: string, durationMs: number, kind: WorkflowNode['kind'] = 'gen_video'): UpstreamMediaItem {
  return {
    nodeId, durationMs, nodeKind: kind, blobSha: nodeId, takeId: null, port: '', label: nodeId,
    mime: kind === 'gen_video' ? 'video/mp4' : 'audio/wav',
  }
}

function sources(): CollectedInputs {
  return {
    videos: [media('first', 2000), media('second', 3000)],
    audios: [media('v1', 550, 'gen_tts'), media('v2', 900, 'gen_tts')],
    text: '', texts: [], cues: [], images: [], firstFrame: null, lastFrame: null, refImages: [], byPort: new Map(),
  }
}

function scene(timeline: Record<string, unknown> = {}) {
  return {
    node: node('cut', 'compose_cut'), projectSettings: { workflowTimeline: timeline },
    projectAspect: '16:9' as const, inputs: sources(), nodes: [] as WorkflowNode[],
    edges: [{ id: 'edge', projectId: 'p', sourceNodeId: 'v2', sourcePort: 'audio', targetNodeId: 'stt', targetPort: 'audio' }],
  }
}

describe('studio workflow plans', () => {
  it('does not reuse clips, voice edits or export settings from another branch', () => {
    const input = scene({
      composeNodeId: 'another', clips: [{ takeId: 'wrong', blobSha: 'stale' }],
      audioTracks: [{ nodeId: 'v1', muted: true }], subtitles: 'none', resolution: 'vertical',
    })
    input.inputs.cueGroups = [{ nodeId: 'stt', cues: [{ startSec: 0, endSec: 1, text: '第二段' }] }]
    const original = structuredClone(input)
    const prepared = prepareCut(input)
    assert.deepEqual(prepared.takeIds, [])
    const plan = planCut(input, prepared, new Map())
    assert.deepEqual(plan.files, { 'v0.mp4': 'first', 'v1.mp4': 'second', 'a0.wav': 'v1', 'a1.wav': 'v2' })
    assert.equal(plan.request.resolution, '1080p')
    assert.equal(plan.expectedSec, 4.65)
    assert.deepEqual(plan.spec.voice?.map((v) => v.startSec), [0.15, 1.8])
    assert.match(plan.texts['subs.ass']!, /0:00:01\.80,0:00:02\.80/)
    assert.deepEqual(input, original)
  })

  it('keeps a saved edit authoritative, skips unavailable clips, and does not mutate it on a retry', () => {
    const input = scene({
      clips: [
        { takeId: 'unavailable', transition: 'fade' },
        { nodeId: 'first', inSec: 1, outSec: 2, transition: 'fade' },
        { blobSha: 'secondCut', inSec: 1, outSec: 1.5, transition: 'dissolve' },
        { blobSha: 'third', inSec: 0, outSec: 3, transition: 'cut' },
      ],
      audioTracks: [
        { nodeId: 'v1', muted: true },
        { nodeId: 'v2', gain: 1, startSec: 1.125, inSec: 0.4, outSec: 0.2, fadeOutSec: 9 },
      ],
    })
    input.nodes.push({ ...node('first', 'gen_video'), activeTakeId: 'selected', outputData: { qa: { hasAudio: true } } })
    input.node.config = { keepVideoAudio: true, clipAudioGainDb: -58, seamTrimSec: 0.3, transitionDurSec: 1 }
    const prepared = prepareCut(input)
    assert.deepEqual(prepared.takeIds, ['unavailable', 'selected', undefined, undefined])
    const takes = new Map([['selected', 'edited']])
    const plan = planCut(input, prepared, takes)
    assert.deepEqual(plan.spec.clips, [
      { file: 'v0.mp4', inSec: 1, outSec: 2 },
      { file: 'v1.mp4', inSec: 1, outSec: 1.5, seam: 'fade' },
      { file: 'v2.mp4', inSec: 0.25, outSec: 3, seam: 'cut' },
    ])
    assert.equal(plan.files['v0.mp4'], 'edited')
    assert.equal(plan.expectedSec, 4)
    assert.equal(plan.clipKnownHasAudio[0], true)
    assert.equal(plan.clipAudioGainDb, -30)
    assert.deepEqual(plan.spec.voice, [{ file: 'a0.wav', startSec: 1.13, gainDb: 0, inSec: 0.4, durationSec: 0.9, fadeOutSec: 5 }])
    const retry = planCut(input, prepared, takes)
    assert.deepEqual(retry, plan)
    assert.notEqual(retry.spec.clips[0], plan.spec.clips[0])
  })

  it('never substitutes a missing video, an unready first frame, or a disabled speech channel', () => {
    const input = scene()
    input.inputs.videos = []
    assert.throws(() => planCut(input, prepareCut(input), new Map()), { code: 'INVALID_INPUT' })
    input.node = node('gen', 'gen_video', { mode: 'i2v' })
    assert.throws(() => videoRequest(input, () => assert.fail('provider must not be selected')), { code: 'INVALID_INPUT' })
    assert.throws(() => speechRequest(node('voice', 'gen_tts'), 'text', 'edge', null), { code: 'STUDIO_PROVIDER_UNCONFIGURED' })
  })
})
