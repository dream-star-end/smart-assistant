import { describe, expect, it } from 'vitest'
import { type CreativeAsset, creativeSrt, feeFor, isCreative } from './creative'
import { timeline } from './model'
import type { StudioProjectView } from './types'
function fixture() {
  const asset: CreativeAsset = {
    id: 'caption',
    name: '天气',
    kind: 'reference',
    locked: false,
    descriptor: null,
    blobSha: null,
    voiceId: null,
    createdAt: '',
    meta: {
      source: 'director_tools',
      job: { kind: 'captions' },
      durationMs: 6500,
      cues: [{ startSec: 0.25, endSec: 6.5, text: '雨停了' }],
    },
  }
  const view = {
    project: { settings: {} },
    shots: [
      { id: 'one', ordinal: 0, spec: { durationSec: 4 } },
      { id: 'two', ordinal: 1, spec: { durationSec: 3 } },
    ],
    lines: [],
    takes: [],
    assets: [asset],
  } as unknown as StudioProjectView
  return { view, asset }
}
describe('creative assets', () => {
  it('are opt-in: no media on the timeline before explicit placement; reorder follows shot and not absolute time', () => {
    const { view } = fixture()
    expect(timeline(view).layers).toBeUndefined()
    view.project.settings.creativeLayers = [
      { kind: 'captions', assetId: 'caption', shotId: 'two', offsetSec: 0.25, gainDb: 0 },
    ]
    expect(timeline(view).layers?.[0]).toMatchObject({ start: 4.25, end: 7 })
    view.shots[0]!.ordinal = 2
    expect(timeline(view).layers?.[0]).toMatchObject({ start: 0.25, end: 6.75 })
    view.shots.pop()
    expect(timeline(view).layers).toBeUndefined()
  })
  it('downloads source-relative SRT, not timeline offsets, and excludes regular uploads', () => {
    const { asset } = fixture()
    expect(creativeSrt(asset)).toBe('1\n00:00:00,250 --> 00:00:06,500\n雨停了')
    expect(isCreative({ ...asset, meta: { source: 'user_upload' } })).toBe(false)
    expect(feeFor('voice', false, 'sound')).toBe(
      'OpenAI Sound · 发送至 OpenAI，使用本人订阅额度，按实际生成结算',
    )
  })
})
