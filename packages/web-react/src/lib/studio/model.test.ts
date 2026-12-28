import { describe, expect, test } from 'vitest'
import { eventText, eventTone, rulerTicks, shotCard, takeMediaKind, timeline } from './model'
import type { StudioProjectView, StudioShot, StudioTake } from './types'

const shot = (i: number, over: Partial<StudioShot> = {}): StudioShot => ({
  id: `s${i}`,
  ordinal: i,
  spec: { title: `T${i}`, durationSec: 5 },
  status: 'planned',
  activeTakeId: null,
  ...over,
})
const take = (over: Partial<StudioTake>): StudioTake => ({
  id: 't',
  ownerKind: 'shot_video',
  ownerId: 's0',
  version: 1,
  provider: 'muse-video',
  model: 'muse-video',
  op: 'video.from_image',
  status: 'succeeded',
  errorCode: null,
  costCredits: '50',
  qa: null,
  blobSha: 'a'.repeat(64),
  createdAt: '',
  finishedAt: null,
  ...over,
})
const view = (over: Partial<StudioProjectView>): StudioProjectView => ({
  project: {} as never,
  shots: [],
  lines: [],
  assets: [],
  takes: [],
  events: [],
  ...over,
})

test('OCV5-1572: workflow media render by output operation, not a shared owner kind', () => {
  const kind = (op: string) => takeMediaKind({ ownerKind: 'bible', op })
  expect(kind('video.from_image')).toBe('video')
  expect(kind('video.upscale')).toBe('video')
  expect(kind('video.extract_frame')).toBe('image')
  expect(kind('image.generate')).toBe('image')
  expect(kind('voice.tts')).toBe('audio')
  expect(kind('audio.sfx')).toBe('audio')
  expect(takeMediaKind({ ownerKind: 'final', op: 'compose' })).toBe('video')
  expect(takeMediaKind({ ownerKind: 'shot_frame', op: 'video.from_image' })).toBe('image')
})

describe('shotCard (OCV5-593)', () => {
  test('ready shot shows its QA score and the newest media', () => {
    const v = view({
      shots: [shot(0, { status: 'ready' })],
      takes: [take({ id: 'a', version: 1 }), take({ id: 'b', version: 2, qa: { score: 0.91 } })],
    })
    const m = shotCard(v, v.shots[0]!)
    expect(m.tone).toBe('ok')
    expect(m.chip).toBe('通过 0.91')
    expect(m.shown?.id).toBe('b')
    expect(m.versions).toBe(2)
    expect(m.costCredits).toBe(100)
  })

  test('the adopted take wins over a newer one; needs_user / queued / running tones', () => {
    const v = view({
      shots: [
        shot(0, { status: 'needs_user', activeTakeId: 'a' }),
        shot(1),
        shot(2, { status: 'generating' }),
      ],
      takes: [
        take({ id: 'a', version: 1 }),
        take({ id: 'b', version: 2 }),
        take({ id: 'q', ownerId: 's1', status: 'queued', blobSha: null }),
      ],
    })
    expect(shotCard(v, v.shots[0]!).shown?.id).toBe('a')
    expect(shotCard(v, v.shots[0]!).tone).toBe('needs')
    expect(shotCard(v, v.shots[1]!).tone).toBe('queued')
    expect(shotCard(v, v.shots[2]!).tone).toBe('gen')
  })

  test('a paused project with nothing in flight says so instead of 生成中', () => {
    const project = {
      id: 'p',
      title: '',
      brief: '',
      status: 'paused' as const,
      autonomy: 'max' as const,
      aspect: '16:9' as const,
      fps: 24,
      targetSec: 30,
      budgetCredits: '1',
      spentCredits: '0',
      reservedCredits: '0',
      settings: {},
      rev: 1,
      createdAt: '',
      updatedAt: '',
    }
    const held = view({
      project,
      shots: [shot(0, { status: 'generating' })],
      takes: [take({ status: 'failed', blobSha: null, errorCode: 'PROVIDER_OFFLINE' })],
    })
    expect(shotCard(held, held.shots[0]!).chip).toBe('已暂停，需要你')
    expect(shotCard(held, held.shots[0]!).tone).toBe('needs')
    const busy = view({
      project,
      shots: [shot(0, { status: 'generating' })],
      takes: [take({ status: 'running', blobSha: null })],
    })
    expect(shotCard(busy, busy.shots[0]!).chip).toBe('生成中')
    const outage = view({
      project: { ...project, status: 'awaiting_user', settings: { awaitingReason: 'provider_failure' } },
      shots: [shot(0, { status: 'generating' })],
      takes: [take({ status: 'failed', blobSha: null, errorCode: 'MUSE_BRIDGE_LOST' })],
    })
    expect(shotCard(outage, outage.shots[0]!).chip).toBe('已暂停，需要你')
  })

  test('a needs_user shot whose newest take failed reads as 失败，需要你', () => {
    const v = view({
      shots: [shot(0, { status: 'needs_user' })],
      takes: [take({ status: 'failed', blobSha: null, errorCode: 'PROVIDER_OFFLINE' })],
    })
    expect(shotCard(v, v.shots[0]!).chip).toBe('失败，需要你')
  })
})

describe('timeline (OCV5-593)', () => {
  test('clips follow shot durations; lines sit inside their shot; music is the newest music take', () => {
    const v = view({
      shots: [shot(1, { spec: { durationSec: 4 } }), shot(0, { spec: { durationSec: 6 } })],
      lines: [
        {
          id: 'l1',
          shotId: 's0',
          ordinal: 0,
          speakerAssetId: null,
          text: 'a',
          emotion: null,
          speed: null,
          status: 'ready',
          activeTakeId: null,
        },
        {
          id: 'l2',
          shotId: 's0',
          ordinal: 1,
          speakerAssetId: null,
          text: 'b',
          emotion: null,
          speed: null,
          status: 'ready',
          activeTakeId: null,
        },
        {
          id: 'l3',
          shotId: null,
          ordinal: 2,
          speakerAssetId: null,
          text: 'c',
          emotion: null,
          speed: null,
          status: 'ready',
          activeTakeId: null,
        },
      ],
      takes: [
        take({ id: 'm1', ownerKind: 'music', ownerId: 'p', version: 1 }),
        take({ id: 'm2', ownerKind: 'music', ownerId: 'p', version: 2 }),
      ],
    })
    const tl = timeline(v)
    expect(tl.total).toBe(10)
    expect(tl.clips.map((c) => [c.shot.id, c.start, c.end])).toEqual([
      ['s0', 0, 6],
      ['s1', 6, 10],
    ])
    expect(tl.lines.map((l) => l.line.id)).toEqual(['l1', 'l2'])
    expect(tl.lines[0]!.start).toBeCloseTo(0.15)
    expect(tl.lines[1]!.end).toBeCloseTo(5.85)
    expect(tl.music?.id).toBe('m2')
  })

  test('narration with known lengths sits where compose puts it; too long reads as not fitting (FE-6)', () => {
    const line = (id: string, ordinal: number, takeId: string) => ({
      id,
      shotId: 's0',
      ordinal,
      speakerAssetId: null,
      text: id,
      emotion: null,
      speed: null,
      status: 'ready' as const,
      activeTakeId: takeId,
    })
    const voiced = (id: string, ownerId: string, ms: number | null) =>
      take({ id, ownerKind: 'line', ownerId, durationMs: ms })
    const placed = timeline(
      view({
        shots: [shot(0, { spec: { durationSec: 6 } })],
        lines: [line('a', 0, 'ta'), line('b', 1, 'tb')],
        takes: [voiced('ta', 'a', 2000), voiced('tb', 'b', 1500)],
      }),
    )
    expect(placed.lines.map((l) => [l.line.id, l.start, l.end, l.placed, l.fits])).toEqual([
      ['a', 0.15, 2.15, true, true],
      ['b', expect.closeTo(2.45), expect.closeTo(3.95), true, true],
    ])
    const tooLong = timeline(
      view({
        shots: [shot(0, { spec: { durationSec: 3 } })],
        lines: [line('a', 0, 'ta'), line('b', 1, 'tb')],
        takes: [voiced('ta', 'a', 2000), voiced('tb', 'b', 1500)],
      }),
    )
    expect(tooLong.lines.every((l) => l.placed && !l.fits)).toBe(true)
    // One length unknown: the shot is shared evenly, as before.
    const unknown = timeline(
      view({
        shots: [shot(0, { spec: { durationSec: 6 } })],
        lines: [line('a', 0, 'ta'), line('b', 1, 'tb')],
        takes: [voiced('ta', 'a', 2000), voiced('tb', 'b', null)],
      }),
    )
    expect(unknown.lines.map((l) => [l.start, l.end, l.placed])).toEqual([
      [0.15, 2.85, false],
      [3.15, 5.85, false],
    ])
  })

  test('a clip is as long as compose cuts it: planned, capped by the real video (r1 P2)', () => {
    const v = view({
      shots: [
        shot(0, { spec: { durationSec: 6 }, activeTakeId: 'v0' }),
        shot(1, { spec: { durationSec: 4 }, activeTakeId: 'v1' }),
      ],
      takes: [
        take({ id: 'v0', ownerKind: 'shot_video', ownerId: 's0', durationMs: 4000 }),
        take({ id: 'v1', ownerKind: 'shot_video', ownerId: 's1', durationMs: 9000 }),
      ],
    })
    expect(timeline(v).clips.map((c) => [c.start, c.end])).toEqual([
      [0, 4],
      [4, 8],
    ])
  })

  test('a shot without a duration counts as 5 s; ruler steps scale with length', () => {
    expect(timeline(view({ shots: [shot(0, { spec: {} })] })).total).toBe(5)
    expect(rulerTicks(10)).toEqual([0, 2, 4, 6, 8, 10])
    expect(rulerTicks(37)).toEqual([0, 5, 10, 15, 20, 25, 30, 35])
    expect(rulerTicks(0)).toEqual([0])
  })
})

describe('eventText', () => {
  test('keeps human guidance without exposing internal event types or provider errors', () => {
    expect(
      eventText({ id: '1', ts: '', type: 'shot.ready', payload: { message: '#2 通过' } }),
    ).toBe('#2 通过')
    expect(eventText({ id: '1', ts: '', type: 'project.created', payload: null })).toBe(
      '项目已创建',
    )
    expect(eventText({ id: '1', ts: '', type: 'x.y', payload: null })).toBe('项目进度更新')
    const failure = { id: '1', ts: '', type: 'take.failed', payload: { message: '生成失败：HTTP 503' } }
    expect(eventText(failure)).toBe('生成失败')
    const recovering = { ...failure, payload: { message: '模型失败（FLOW_BUSY），会自动换下一个可用的服务。' } }
    expect(eventText(recovering)).toBe('这次生成未完成，会自动换下一个可用的服务。')
    expect(eventTone(recovering)).toBe('retry')
    expect(eventTone(failure)).toBe('bad')
    expect(eventTone({ ...failure, type: 'project.canceled' })).toBe('info')
    expect(eventText({ ...failure, type: 'director.message' })).toBe('生成失败：HTTP 503')
  })
})
