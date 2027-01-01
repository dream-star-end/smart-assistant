import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { planCut, prepareCut } from '../media-studio/workflow/composeCutPlan.js'
import { type CollectedInputs, type UpstreamMediaItem, speechRequest, videoRequest } from '../media-studio/workflow/nodeRequests.js'
import { type WorkflowNode, isUserLockedTimeline } from '../media-studio/workflow/types.js'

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
  it('mixes a locked native take independently across picture cuts and keeps SFX off the dialogue bus', () => {
    const gainKeyframes = [{ atSec: 0, gainDb: 0 }, { atSec: 1, gainDb: -9 }]
    const effects = [{ type: 'highpass', hz: 200 }]
    const input = scene({
      keepVideoAudio: false,
      audioTracks: [
        { kind: 'sfx', takeId: 'rain', startSec: 1.4, inSec: 0.2, outSec: 1.8, gain: 1, ducking: true, duckDb: 9, effects, gainKeyframes },
        { kind: 'voice', nodeId: 'v1', startSec: 2 },
      ],
    })
    const cut = prepareCut(input)
    const plan = planCut(input, cut, new Map([['rain', 'first']]))
    assert.equal(plan.request.keepVideoAudio, false)
    assert.deepEqual(plan.spec.voice?.[0], {
      file: 'v0.mp4', bed: true, startSec: 1.4, inSec: 0.2, outSec: 1.8, gainDb: 0, duckDb: 9, effects, gainKeyframes,
    })
    assert.equal(plan.spec.voice?.[1]?.bed, undefined)
    input.node.config = { ducking: false }
    assert.equal(planCut(input, cut, new Map([['rain', 'first']])).spec.voice?.[0]?.duckDb, 0)
  })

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

  it('honors explicit export choices, empty tracks and source sound without changing legacy empty semantics', () => {
    const input = scene({
      exportMode: 'timeline', resolution: 'vertical', subtitles: 'none',
      audioMode: 'manual', audioTracks: [], keepVideoAudio: false,
    })
    input.node.config = { resolution: '1080p', subtitles: 'burn', keepVideoAudio: true }
    input.inputs.cues = [{ startSec: 0, endSec: 1, text: 'not burned' }]
    const cut = planCut(input, prepareCut(input), new Map())
    assert.equal(cut.spec.width, 1080)
    assert.equal(cut.spec.height, 1920)
    assert.equal(cut.spec.voice, undefined)
    assert.equal(cut.spec.subtitles, undefined)
    assert.equal(cut.clipAudioGainDb, undefined)
    assert.equal(isUserLockedTimeline({ editedBy: 'user', audioMode: 'manual', audioTracks: [] }), true)
    assert.equal(isUserLockedTimeline({ editedBy: 'user', audioTracks: [] }), false)
    input.projectSettings.workflowTimeline = { clipMode: 'manual', clips: [] }
    assert.throws(() => planCut(input, prepareCut(input), new Map()), { code: 'INVALID_INPUT' })
    input.projectSettings.workflowTimeline = { audioTracks: [], resolution: 'vertical' }
    const legacy = planCut(input, prepareCut(input), new Map())
    assert.equal(legacy.spec.width, 1920)
    assert.equal(legacy.spec.voice?.length, 2)
    assert.equal(legacy.clipAudioGainDb, -18)
  })

  it('intersects source subtitles before shifting, and repeats them per occurrence in the actual cut', () => {
    const input = scene({
      exportMode: 'timeline', subtitles: 'srt', clipMode: 'manual',
      clips: [
        { id: 'a', nodeId: 'first', blobSha: 'first', inSec: 1, outSec: 3 },
        { id: 'b', nodeId: 'first', blobSha: 'first', inSec: 1.5, outSec: 4, transition: 'fade' },
      ],
    })
    input.node.config = { transition: 'cut', subtitles: 'burn' }
    input.edges = [{ id: 'e', sourceNodeId: 'first', sourcePort: 'video', targetNodeId: 'stt', targetPort: 'video', projectId: 'p' }]
    input.inputs.cueGroups = [{ nodeId: 'stt', cues: [
      { startSec: 0, endSec: 0.7, text: 'removed' },
      { startSec: 2, endSec: 2.5, text: 'twice' },
      { startSec: 3.75, endSec: 4.25, text: 'tail' },
    ] }]
    const plan = planCut(input, prepareCut(input), new Map())
    assert.equal(plan.expectedSec, 4.15)
    assert.equal(plan.spec.subtitles, undefined)
    assert.deepEqual(plan.clipMap.map(c => [c.clipId, c.startSec, c.endSec]), [['a', 0, 2], ['b', 1.65, 4.15]])
    assert.doesNotMatch(plan.srt!, /removed/)
    assert.equal(plan.srt?.match(/twice/g)?.length, 2)
    assert.match(plan.srt!, /00:00:01,000 --> 00:00:01,500/)
    assert.match(plan.srt!, /00:00:02,150 --> 00:00:02,650/)
    assert.match(plan.srt!, /00:00:03,900 --> 00:00:04,150/)
  })

  it('honors voice take identity and the J-cut source trim for each repeated cue', () => {
    const input = scene({
      subtitles: 'srt',
      audioTracks: [0, 2].map(startSec => ({
        kind: 'voice', nodeId: 'v2', takeId: 'earlier-take', startSec, inSec: 0.4, outSec: 0.9,
      })),
    })
    input.inputs.cueGroups = [{ nodeId: 'stt', cues: [{ startSec: 0.1, endSec: 0.7, text: 'word' }] }]
    const prepared = prepareCut(input)
    assert.ok(prepared.takeIds.includes('earlier-take'))
    const plan = planCut(input, prepared, new Map([['earlier-take', 'earlier-media']]))
    assert.equal(plan.files['a0.wav'], 'earlier-media')
    assert.match(plan.srt!, /00:00:00,000 --> 00:00:00,300/)
    assert.match(plan.srt!, /00:00:02,000 --> 00:00:02,300/)
  })

  it('does not give a narration slot to effects or music, and honors manual offsets and source gain after reorder', () => {
    const input = scene()
    input.inputs.audios.splice(1, 0, media('effect', 400, 'gen_sfx'), media('score', 8000, 'gen_music'))
    const direct = planCut(input, prepareCut(input), new Map())
    assert.deepEqual(direct.spec.voice?.map(v => v.startSec), [0.15, 0, 1.8])
    assert.equal(direct.spec.music?.gainDb, -8)
    input.projectSettings.workflowTimeline = {
      clipMode: 'manual', keepVideoAudio: true, clipAudioGainDb: -7,
      clips: [
        { id: 'b', nodeId: 'second', blobSha: 'second', inSec: 0, outSec: 3 },
        { id: 'a', nodeId: 'first', blobSha: 'first', inSec: 0, outSec: 2, transition: 'fade' },
      ],
      audioTracks: [
        { nodeId: 'v1', kind: 'voice', startSec: 0.15, clipId: 'a', clipOffsetSec: -0.1 },
        { nodeId: 'v2', kind: 'voice', startSec: 1.8, clipId: 'b', clipOffsetSec: 0.15 },
        { nodeId: 'effect', kind: 'sfx', startSec: 1.2 },
      ],
    }
    const after = planCut(input, prepareCut(input), new Map())
    assert.deepEqual(after.spec.voice?.map(v => v.startSec), [2.55, 0.15, 1.2])
    assert.equal(after.clipAudioGainDb, -7)
    assert.equal(direct.clipAudioGainDb, undefined)
  })

  it('keeps an explicitly requested title at the end even when dialogue captions are disabled', () => {
    const input = scene({ exportMode: 'timeline', subtitles: 'none' })
    const projectSettings = { ...input.projectSettings, filmPlan: {
      version: 1, titlePlacement: 'end', title: 'Final shot', titleDurationSec: 1.25, strategy: {}, shots: [],
    } }
    input.inputs.cues = [{ startSec: 1, endSec: 2, text: 'unwanted' }]
    const args = { ...input, projectSettings }
    const plan = planCut(args, prepareCut(args), new Map())
    assert.match(plan.texts['subs.ass']!, /0:00:03\.40,0:00:04\.65.*Final shot/)
    assert.doesNotMatch(plan.texts['subs.ass']!, /unwanted/)
    assert.equal(plan.srt, null)
  })

  it('follows projected shot IDs across silent shots and orders two lines within one shot', () => {
    const input = scene()
    input.node.config.transition = 'cut'
    input.inputs.videos = Array.from({ length: 8 }, (_, i) => media(`shot${i + 1}`, 5000))
    input.nodes = input.inputs.videos.map((v, i) => node(v.nodeId, 'gen_video', { shotId: `s${i + 1}` }))
    input.inputs.audios = [1, 3, 3, 8].map((n, i) => {
      const id = `voice${i}`
      input.nodes.push(node(id, 'gen_tts', { shotId: `s${n}` }))
      return media(id, 1000, 'gen_tts')
    })
    const direct = planCut(input, prepareCut(input), new Map())
    assert.deepEqual(direct.spec.voice?.map(t => t.startSec), [0.15, 10.15, 11.35, 35.15])
    input.inputs.videos.reverse()
    const reversed = planCut(input, prepareCut(input), new Map())
    assert.deepEqual(reversed.spec.voice?.map(t => t.startSec), [35.15, 25.15, 26.35, 0.15])
  })

  it('never rebinds a lost video or voice take to the latest node output', () => {
    const input = scene({
      clips: [{ id: 'v', nodeId: 'first', takeId: 'old', inSec: 0, outSec: 1, blobSha: 'cached' }],
    })
    input.nodes = [{ ...node('first', 'gen_video'), activeTakeId: 'new', outputData: { blobSha: 'new-file' } }]
    assert.throws(() => planCut(input, prepareCut(input), new Map()), /锁定的画面版本不可用/)
    input.projectSettings.workflowTimeline = {
      audioTracks: [{ id: 'voice', nodeId: 'v1', takeId: 'old-audio', kind: 'voice', startSec: 0 }],
    }
    assert.throws(() => planCut(input, prepareCut(input), new Map()), /锁定的音频版本不可用/)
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

describe('versioned film-time caption track', () => {
  const cues = [
    { startSec: 0.114, endSec: 1.031, text: '30 颗排成一行' },
    { startSec: 1.115, endSec: 3, text: '刚好横跨一滴直径 3 毫米的水' },
  ]
  const style = { position: 'top', sizePct: 5, outline: 0 }
  function render(captionTrack: unknown, subtitles = 'burn', composeNodeId = 'cut') {
    const input = scene({ composeNodeId, exportMode: 'timeline', captionTrack, subtitles })
    input.inputs.cues = [{ startSec: 0, endSec: 1, text: '原始自动字幕' }]
    return planCut(input, prepareCut(input), new Map())
  }

  it('reuses exact hand-edited boundaries in ASS and SRT, isolating revisions and other branches', () => {
    const track = { cues, style }
    const first = render(track)
    const ass = first.texts['subs.ass']!
    assert.match(ass, /Noto Sans CJK SC,54,.*?,1,0,1,8,60,60,/)
    assert.equal((ass.match(/Dialogue:/g) ?? []).length, 2)
    assert.doesNotMatch(ass, /原始自动字幕/)
    assert.deepEqual(first.cues, cues)
    assert.deepEqual(render(track), first)
    const srt = render(track, 'srt')
    assert.match(srt.srt!, /00:00:01,115 --> 00:00:03,000\n刚好横跨/)
    assert.equal(srt.spec.subtitles, undefined)
    assert.match(render(track, 'burn', 'elsewhere').texts['subs.ass']!, /原始自动字幕/)
    assert.ok(isUserLockedTimeline({ editedBy: 'agent', clipMode: 'manual' }))
    assert.ok(isUserLockedTimeline({ captionTrack: { cues } }))
  })

  it('rejects bad times, style injection, truncation and unintentional overrun', () => {
    for (const bad of [
      { cues: [] }, { cues: [...cues, ...cues] }, { cues: [{ ...cues[0], text: '字'.repeat(201) }] },
      { cues, style: { position: 'top,100' } }, { cues, style: { outline: -1 } },
      { cues: [{ startSec: 0.01, endSec: 0.012, text: '无效' }] },
      { cues, style: { sizePct: Number.NaN } },
    ]) assert.throws(() => render(bad), { code: 'INVALID_PATCH' })
    const pastEnd = { cues: [{ ...cues[0], endSec: 5 }] }
    assert.throws(() => render(pastEnd), /第 1 条手工字幕超过片尾/)
    assert.equal(render(pastEnd, 'none').spec.subtitles, undefined)
  })
})
