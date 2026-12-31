import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { finishFor } from '../compose/finish.js'
import { buildComposeJob, finalQa } from '../orchestrator/composeJob.js'
import { type DState, decide } from '../orchestrator/decide.js'
import {
  buildFilmPlan,
  directorBrief,
  exactSchedule,
  filmPlanSummary,
} from '../orchestrator/filmPlan.js'
import { buildPlanPrompt, parsePlan } from '../orchestrator/plan.js'
import { framePrompt, shotBible, videoPrompt } from '../orchestrator/prompts.js'
import { buildQaPrompt } from '../orchestrator/qa.js'
import { narrationSetting } from '../providers/adapters/minimaxSpeech.js'

const base = {
  targetSec: 30,
  aspect: '16:9' as const,
  autoFinish: true,
  available: { image: true, video: true, voice: true, music: true },
  voices: [
    { voiceId: 'a', name: '甲', description: [] },
    { voiceId: 'b', name: '乙', description: [] },
  ],
}
const cast = [
  { name: '甲', kind: 'character' as const, descriptor: '琥珀眼白尾尖' },
  { name: '乙', kind: 'character' as const, descriptor: '黑色皮毛' },
  { name: '雪原', kind: 'scene' as const, descriptor: '雪地侧光' },
]
const take = {
  title: '冬日来客',
  audience: '自然爱好者',
  goal: '观察动物如何辨别方向',
  avoid: ['不要虚构捕猎结果'],
  narration: { voiceId: 'a', emotion: '沉稳', speed: 0.95 },
  music: { mood: '宁静' },
  bible: cast,
  shots: [
    {
      framing: '特写',
      title: '耳尖',
      action: '甲耳尖一转',
      durationSec: 3,
      anchors: ['甲'],
      dialogue: '它听见了什么？',
    },
    {
      framing: '全景',
      title: '方向',
      action: '雪原晨光',
      durationSec: 5,
      anchors: ['雪原', '甲'],
      axis: '向右',
    },
    { framing: '空镜', title: '雪面', action: '积雪', durationSec: 5, anchors: ['雪原', '甲'] },
    {
      framing: '侧面',
      title: '起跳',
      action: '甲起跳',
      durationSec: 6,
      anchors: ['甲'],
      entry: '伏低',
      exit: '落雪',
    },
    {
      framing: '中景',
      title: '离场',
      action: '甲向右走',
      durationSec: 8,
      anchors: ['甲'],
      link: 'relay',
    },
    { framing: '空镜', title: '留下', action: '脚印', durationSec: 3, anchors: ['雪原'] },
  ],
}
function fixture(brief: string, raw: unknown = take) {
  const input = { ...base, brief }
  const plan = parsePlan(JSON.stringify(raw), input)
  return buildFilmPlan(plan, input, 'p1', new Map(plan.shots.map((_, i) => [i, `s${i}`])))
}

describe('Film intent → shot → measured cut', () => {
  it('T16/17: preserves the fox beats, filters the empty shot and shares QA criteria', () => {
    const plan = fixture('30 秒冬日红狐纪录片，旁白沉稳，结尾出片名。')
    assert.deepEqual(
      plan.shots.map((s) => s.durationSec),
      [3, 5, 5, 6, 8, 3],
    )
    assert.equal(plan.strictDuration, true)
    assert.equal(plan.shots[0]!.emotion, '沉稳')
    const empty = plan.shots[2]!
    assert.deepEqual(
      shotBible(empty, cast).map((a) => a.name),
      ['雪原'],
    )
    assert.doesNotMatch(framePrompt(empty, cast, '16:9'), /琥珀眼|黑色皮毛/)
    assert.match(videoPrompt(plan.shots[3]!), /起始：伏低；收势：落雪/)
    assert.match(videoPrompt(plan.shots[4]!), /承接前镜/)
    assert.equal(plan.shots[5]!.link, 'independent')
    const prompt = buildQaPrompt({
      target: 'clip',
      shot: { ...empty, selection: plan.strategy.selection },
      bible: shotBible(empty, cast),
      candidates: ['F1'],
      references: ['R1'],
    })
    assert.match(prompt, /不推断未拍到的结果/)
    assert.doesNotMatch(prompt, /琥珀眼|黑色皮毛/)
    const summary = filmPlanSummary({ filmPlan: plan })
    assert.match(summary, /"titlePlacement":"end"/)
    assert.match(summary, /沉稳/)
    assert.doesNotMatch(summary, /它听见了什么/)
  })

  it('T17: same setup can cut from A to the location to B without leaking A', () => {
    const shots = [
      { ...take.shots[0], durationSec: 6 },
      { ...take.shots[2], durationSec: 12 },
      { ...take.shots[3], action: '乙进入', durationSec: 12, anchors: ['乙'], exclude: ['甲'] },
    ]
    const plan = fixture('30秒产品片，最后3秒出片名。不要字幕，不配乐', { ...take, shots })
    assert.deepEqual(
      plan.shots.map((s) => s.anchors),
      [['甲'], ['雪原'], ['乙']],
    )
    assert.equal(plan.subtitles, 'none')
    const finish = finishFor({ finishMode: 'auto', filmTitle: plan.title, filmPlan: plan })
    const clips = plan.shots.map((s) => ({
      id: s.shotId,
      ordinal: s.ordinal,
      durationSec: s.durationSec,
      videoSec: s.durationSec,
      videoSha: 'v',
    }))
    const source = {
      finish,
      shots: clips,
      aspect: '16:9' as const,
      music: null,
      lines: [
        {
          id: 'l',
          shotId: 's0',
          ordinal: 0,
          text: '不烧进画面的旁白',
          audioSec: 2,
          audioSha: 'a',
          audioMime: 'audio/mpeg',
        },
      ],
    }
    const cut = buildComposeJob({
      ...source,
      variant: { resolution: '1080p', subtitles: plan.subtitles },
    })
    assert.match(cut.texts['subs.ass']!, /Dialogue: 1,0:00:27\.00,0:00:30\.00/)
    assert.doesNotMatch(cut.texts['subs.ass']!, /不烧进画面的旁白/)
    assert.equal(cut.spec.voice?.length, 1)
    assert.equal(cut.expectedSec, 30)
    const soft = buildComposeJob({
      ...source,
      variant: { resolution: 'vertical', subtitles: 'srt' },
    })
    assert.equal(soft.spec.width, 1080)
    assert.match(soft.srt!, /不烧进画面的旁白/)
    assert.match(soft.texts['subs.ass']!, /0:00:27\.00,0:00:30\.00/)
    assert.throws(
      () =>
        buildComposeJob({
          ...source,
          shots: clips.slice(0, 2),
          variant: { resolution: '1080p', subtitles: 'none' },
        }),
      /锁定/,
    )
    assert.throws(
      () =>
        fixture('产品片', {
          ...take,
          shots: [{ ...shots[0], anchors: ['不存在'] }, ...shots.slice(1)],
        }),
      /schema/,
    )
  })

  it('T18: strictly silent, narration-only and atmospheric requests are not interchangeable', () => {
    const silent = fixture('全程静音，不要字幕，30秒')
    assert.equal(silent.narration, null)
    assert.ok(silent.noMusic && silent.shots.every((s) => !s.dialogue))
    const room = fixture('只要环境声，无旁白，不要背景音乐')
    assert.ok(room.ambientRequested && !room.silent && room.noVoice && room.noMusic)
    assert.equal(fixture('不要静音').silent, false)
    assert.equal(fixture('只保留环境声').noMusic, true)
    assert.equal(fixture('只保留环境声').noVoice, true)
    assert.equal(fixture('不保留原声').ambientRequested, false)
    assert.equal(fixture('仅旁白').noVoice, false)
    assert.equal(fixture('仅旁白').noMusic, true)
    assert.deepEqual(narrationSetting(take.narration), { speed: 0.95, emotion: 'calm' })
    assert.deepEqual(narrationSetting({ speed: -1, emotion: '无对应选项' }), {})
    assert.throws(
      () =>
        fixture('双人', { ...take, shots: take.shots.map((s) => ({ ...s, voiceId: 'unlisted' })) }),
      /schema/,
    )
    const probe = { streams: [{ codec_type: 'video' }], format: { duration: '30.02' } }
    assert.ok(finalQa(probe, 30, { targetSec: 30 }).passed)
    assert.equal(finalQa(probe, 30, { requireAudio: true }).passed, false)
    assert.equal(
      finalQa({ ...probe, format: { duration: '30.2' } }, 30, { targetSec: 30 }).passed,
      false,
    )
  })

  it('T18: one real line tests a voice; no paid video until its own speech has a take', () => {
    const state: DState = {
      inflight: 0,
      status: 'running',
      hasPlanTask: false,
      assets: [],
      composeQueued: false,
      musicSkippedNoted: true,
      canCompose: false,
      narrationVoiceId: 'a',
      canDispatch: base.available,
      shots: [{ id: 's0', ordinal: 0, status: 'planned', activeTakeId: null, frameTakeId: null }],
      lines: [0, 1].map((i) => ({
        id: `l${i}`,
        voiceId: 'a',
        shotId: `s${i}`,
        status: 'planned',
        activeTakeId: null,
      })),
      takes: [
        {
          id: 'f',
          ownerId: 's0',
          ownerKind: 'shot_frame',
          status: 'succeeded',
          version: 1,
          provider: 'image',
          blobSha: 'x',
        },
      ],
    }
    const calls = () =>
      decide(state).flatMap((a) => (a.type === 'dispatch' ? [a.dispatch.ownerId] : []))
    assert.deepEqual(calls(), ['l0'])
    state.lines[0]!.status = 'failed'
    assert.deepEqual(calls(), [])
    state.lines[0]!.status = 'ready'
    state.lines[0]!.activeTakeId = 'ok'
    assert.deepEqual(calls(), ['s0', 'l1'])
  })

  it('T22: genre affects structure, selection and sound; strict schedules fit before generating', () => {
    const genres = ['纪录片', '产品片', '科普片'].map((brief) => fixture(brief))
    for (const values of [
      genres.map((g) => g.shots[0]!.purpose),
      genres.map((g) => g.strategy.sound),
      genres.map((g) => g.strategy.selection),
    ]) {
      assert.equal(new Set(values).size, 3)
    }
    assert.match(buildPlanPrompt({ ...base, brief: '科普片' }), /一镜一知识点/)
    assert.equal(directorBrief('大约30秒纪录片', 30).strictDuration, false)
    assert.equal(directorBrief('30秒左右', 30).strictDuration, false)
    assert.equal(exactSchedule([15], 30), null)
    for (let n = 6; n <= 45; n++) {
      const times = exactSchedule([5, 10, 12], n)!
      assert.equal(Math.round(times.reduce((a, b) => a + b, 0) * 100), n * 100)
      assert.ok(times.every((t) => t >= 2 && t <= 15))
    }
  })
})
