import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type DState, decide } from '../orchestrator/decide.js'
import { buildFilmPlan } from '../orchestrator/filmPlan.js'
import { parsePlan } from '../orchestrator/plan.js'
import { framePrompt, shotBible, videoPrompt } from '../orchestrator/prompts.js'
import { buildQaPrompt } from '../orchestrator/qa.js'
import { planDirectorEdges } from '../workflow/directorGuidance.js'
import type { WorkflowEdgeUpsert, WorkflowNodeUpsert } from '../workflow/store.js'
import type { WorkflowNode } from '../workflow/types.js'

const bible = [
  { kind: 'character' as const, name: '林青', descriptor: '蓝围巾', blobSha: 'actor' },
  { kind: 'character' as const, name: '江舟', descriptor: '黄雨衣', blobSha: 'other' },
  { kind: 'scene' as const, name: '港口', descriptor: '潮湿石阶', blobSha: 'dock' },
  { kind: 'scene' as const, name: '车站', descriptor: '候车厅', blobSha: 'station' },
]
const start = {
  action: '林青推门走向港口',
  anchors: ['林青', '港口'],
  axis: '机位在门外，左后方来光',
  direction: '从画左向画右',
  exit: '右手搭在门把上',
}
const available = { image: true, video: true, music: false, voice: false }
function sequence(...beats: Record<string, unknown>[]) {
  const input = { brief: '分镜', targetSec: beats.length * 5, available, voices: [] }
  const raw = {
    title: '远行',
    bible: bible.map(({ blobSha: _, ...entry }) => entry),
    shots: beats.map((b) => ({
      title: '出发',
      framing: '跟拍',
      durationSec: 5,
      action: '向前走',
      ...b,
    })),
    narration: null,
    music: null,
  }
  const plan = parsePlan(JSON.stringify(raw), input)
  const source = structuredClone(plan)
  const film = buildFilmPlan(plan, input, 'film', new Map(beats.map((_, i) => [i, `s${i}`])))
  assert.deepEqual(plan, source, 'the incoming plan is not edited in place')
  return film.shots
}

describe('shot continuity at the plan → generation and review boundary', () => {
  it('carries the last pose and axis only over actual relays, with the same reference images', () => {
    const shots = sequence(start, { link: 'relay', exit: '门已打开' }, { link: 'relay' })
    assert.equal(shots[1]!.entry, start.exit)
    assert.equal(shots[2]!.entry, '门已打开')
    assert.equal(shots[2]!.axis, start.axis)
    const shot = shots[1]!
    const active = shotBible(shot, bible)
    const qa = buildQaPrompt({
      target: 'clip',
      shot,
      bible: active,
      candidates: ['F1'],
      references: ['R1', 'R2'],
    })
    for (const p of [framePrompt(shot, bible, '16:9'), videoPrompt(shot), qa]) {
      for (const text of [start.axis, start.direction, start.exit])
        assert.ok(p.includes(text), text)
      assert.doesNotMatch(p, /黄雨衣|候车厅/)
    }
    const state: DState = {
      inflight: 0,
      status: 'running',
      hasPlanTask: false,
      composeQueued: false,
      musicSkippedNoted: true,
      canCompose: false,
      narrationVoiceId: null,
      canDispatch: available,
      lines: [],
      takes: [],
      assets: bible.map((b) => ({ id: b.name, kind: b.kind, locked: true, blobSha: b.blobSha })),
      shots: shots.map((s) => ({
        id: s.shotId,
        ordinal: s.ordinal,
        status: 'planned',
        activeTakeId: null,
        frameTakeId: null,
        references: shotBible(s, bible).map((a) => a.blobSha),
      })),
    }
    const jobs = decide(state).flatMap((a) => (a.type === 'dispatch' ? [a.dispatch] : []))
    assert.equal(jobs.length, shots.length)
    for (const job of jobs) {
      assert.equal(job.ownerKind, 'shot_frame')
      assert.deepEqual(
        job.inputs.map((i) => i.blobSha),
        ['actor', 'dock'],
      )
    }
  })

  it('keeps the pose across tighter framing, but not notes naming an omitted scene', () => {
    const [, close] = sequence(
      { ...start, axis: '港口左侧的太阳' },
      { link: 'relay', framing: '手部特写', anchors: ['林青'] },
    )
    assert.equal(close!.entry, start.exit)
    assert.equal(close!.axis, undefined)
    assert.equal(close!.direction, start.direction)
    assert.deepEqual(close!.anchors, ['林青'])
  })

  it('fills missing exits from the following entry without overriding explicit staging', () => {
    const [a, b, c] = sequence(
      { ...start, exit: undefined },
      { link: 'relay', entry: '抬手', exit: '拉门', direction: '停下' },
      { link: 'relay', entry: '转身', axis: '改为反打', direction: '朝画左' },
    )
    assert.equal(a!.exit, '抬手')
    assert.equal(b!.direction, '停下')
    assert.equal(c!.entry, '转身')
    assert.equal(c!.axis, '改为反打')
    const p = videoPrompt(c!)
    for (const text of ['拉门', '转身', '停下', '朝画左', start.axis, '改为反打'])
      assert.ok(p.includes(text), text)
    assert.doesNotMatch(p, /抬手|从画左向画右/)
  })

  it('does not carry omitted cast into cuts, reset shots or deliberately empty anchor lists', () => {
    for (const next of [
      { link: 'independent' },
      {},
      { link: 'relay', framing: '空镜' },
      { link: 'relay', anchors: [] },
      { link: 'relay', exclude: ['林青'], action: '江舟进站' },
    ]) {
      const [first, cut] = sequence({ ...start, link: 'relay' }, next)
      assert.equal(first!.link, 'independent')
      assert.ok(!cut!.anchors.includes('林青'))
      assert.doesNotMatch(framePrompt(cut!, bible, '16:9'), /蓝围巾|右手搭在门把上/)
      if (cut!.link === 'independent')
        assert.doesNotMatch(videoPrompt(cut!), /门外|从画左|承接前镜/)
    }
    const [, cut, after] = sequence(
      start,
      { action: '江舟在车站', link: 'independent' },
      { link: 'relay' },
    )
    assert.deepEqual(cut!.anchors, ['江舟', '车站'])
    assert.deepEqual(after!.anchors, cut!.anchors)
    assert.doesNotMatch(videoPrompt(after!), /门外|从画左|门把/)
  })
})

describe('director tail hand-off wiring', () => {
  const clip: WorkflowNodeUpsert = {
    id: 'next',
    kind: 'gen_video',
    config: { link: 'relay', mode: 'i2v', prompt: 'EXACT 用户指定原文' },
  }
  const tail: WorkflowNodeUpsert = {
    id: 'end',
    kind: 'proc_extract_frame',
    config: { position: 'last' },
  }
  const incoming = {
    sourceNodeId: 'prev',
    sourcePort: 'video',
    targetNodeId: 'end',
    targetPort: 'video',
  }
  const wire = {
    sourceNodeId: 'end',
    sourcePort: 'image',
    targetNodeId: 'next',
    targetPort: 'image',
  }
  const plan = (
    nodes: WorkflowNodeUpsert[],
    edges: WorkflowEdgeUpsert[],
    retained: WorkflowEdgeUpsert[] = [],
  ) =>
    planDirectorEdges([], [{ id: 'prev', kind: 'gen_video' }, ...nodes], edges, new Set(), retained)

  it('does not accept a reference, a middle frame or an unconnected extractor as a promised tail', () => {
    assert.throws(
      () => plan([tail, clip], [incoming, { ...wire, targetPort: 'image_ref' }]),
      /尾帧接力/,
    )
    assert.throws(
      () => plan([{ ...tail, config: { position: 'middle' } }, clip], [incoming, wire]),
      /尾帧接力/,
    )
    assert.throws(() => plan([tail, clip], [wire]), /尾帧接力/)
  })

  it('leaves valid, existing, independently wired and exact-prompt nodes alone', () => {
    assert.deepEqual(plan([tail, clip], [wire], [incoming]).upsertEdges, [wire])
    const supplied: WorkflowNodeUpsert = {
      id: 'end',
      kind: 'source_asset',
      config: { mediaKind: 'image' },
    }
    assert.deepEqual(plan([supplied, clip], [wire]).upsertEdges, [wire])
    const extend = { ...clip, config: { mode: 'extend', link: 'relay' } }
    const video = { ...incoming, targetNodeId: 'next' }
    assert.deepEqual(plan([extend], [video]).upsertEdges, [video])
    assert.deepEqual(plan([{ ...clip, config: { mode: 't2v' } }], []).upsertEdges, [])
    const old: WorkflowNode = {
      id: 'next', projectId: 'p', kind: 'gen_video', label: '已采用镜头', position: { x: 0, y: 0 },
      config: { link: 'relay' }, status: 'succeeded', stale: false, activeTakeId: 'keep',
      outputData: {}, lastError: null, progress: 100, progressLabel: '', groupId: null,
      createdAt: '2026-12-30', updatedAt: '2026-12-30',
    }
    assert.deepEqual(planDirectorEdges([old], [clip], [], new Set(), []).upsertEdges, [])
    assert.equal(clip.config?.prompt, 'EXACT 用户指定原文')
  })
})
