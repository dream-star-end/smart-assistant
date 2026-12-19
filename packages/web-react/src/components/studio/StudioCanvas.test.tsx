import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { __resetBlobTickets } from '../../hooks/useBlobUrl'
import { createMemoryAuthSession } from '../../lib/authSession'
import { studioApi } from '../../lib/studio/api'
import { shotCard } from '../../lib/studio/model'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import { type CanvasMedia, canvasMedia } from './StudioCanvasMedia'
import { StudioCanvas } from './StudioCanvas'
import { arrange, fitCamera, layoutKey, locate, readLayout, zoomAt } from './StudioCanvasLayout'

const size = { width: 1053, height: 642, compact: false }
const token = (sub: string) => `header.${btoa(JSON.stringify({ sub }))}.signature`
const project: StudioProjectView = {
  project: {
    id: 'canvas-test',
    title: '试拍',
    brief: '',
    status: 'draft',
    autonomy: 'max',
    aspect: '16:9',
    fps: 24,
    targetSec: 30,
    budgetCredits: '0',
    spentCredits: '0',
    reservedCredits: '0',
    settings: {},
    rev: 1,
    createdAt: '',
    updatedAt: '',
  },
  shots: Array.from({ length: 6 }, (_, ordinal) => ({
    id: `s${ordinal}`,
    ordinal,
    spec: { title: `画面${ordinal}`, durationSec: 5 },
    status: ordinal === 1 ? 'needs_user' : 'planned',
    activeTakeId: null,
  })),
  assets: [],
  lines: [],
  takes: [],
  events: [],
}
function props(view = project, sub = '101') {
  return {
    auth: createMemoryAuthSession(() => {}, token(sub)),
    view,
    cards: view.shots.map((s) => shotCard(view, s)),
    selected: [] as string[],
    onSelect: vi.fn(),
    onOpenShot: vi.fn(),
    onPreview: vi.fn(),
    onTool: vi.fn(),
    follow: false,
    onFollow: vi.fn(),
    focus: null,
  }
}
const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const first = () => btn(/^镜头 01/)
const viewport = () => screen.getByTestId('studio-canvas')
const world = () => viewport().querySelector<HTMLElement>('.sc-world')!.style.transform
const shot = (id: string) => viewport().querySelector<HTMLElement>(`[data-shot-id="${id}"]`)!
const drag = (node: HTMLElement, x: number, y: number, endX: number, endY: number) => {
  fireEvent.pointerDown(node, { clientX: x, clientY: y, pointerId: 1 })
  fireEvent.pointerMove(viewport(), { clientX: endX, clientY: endY, pointerId: 1 })
  fireEvent.pointerUp(viewport(), { pointerId: 1 })
}

beforeEach(() => {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, size.width, size.height),
  )
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  __resetBlobTickets()
  localStorage.removeItem(layoutKey(token('101'), project.project.id)!)
})

describe('StudioCanvas', () => {
  const take = (i: number): StudioTake => ({
    id: `t${i}`,
    ownerId: `s${i}`,
    ownerKind: i ? 'shot_video' : 'shot_frame',
    version: 1,
    provider: 'test',
    model: 'test',
    op: 'test',
    status: 'succeeded',
    errorCode: null,
    costCredits: '0',
    qa: null,
    blobSha: String(i).repeat(64),
    createdAt: '',
    finishedAt: null,
  })

  test('real MediaThumb ticket paths, empty frame, status, review, preview and tool callbacks', async () => {
    vi.spyOn(studioApi, 'blobTicket').mockImplementation(async (_, sha) => ({
      url: `/media/${sha[0]}`,
      expiresInSeconds: 900,
    }))
    const p = props({ ...project, takes: [take(0), take(1)] })
    render(<StudioCanvas {...p} />)
    await waitFor(() => expect(shot('s0').querySelector('img')).toHaveAttribute('src', '/media/0'))
    expect(shot('s1').querySelector('video')).toHaveAttribute('src', '/media/1#t=0.1')
    expect(shot('s1')).toHaveTextContent('需要你')
    expect(shot('s2')).toHaveTextContent('暂无画面')
    expect(shot('s2')).toHaveTextContent('0:05')
    fireEvent.click(btn('审阅镜头 03'))
    fireEvent.click(btn('从镜头 02 预览'))
    expect(p.onOpenShot).toHaveBeenCalledWith('s2')
    expect(p.onPreview).toHaveBeenCalledWith('s1')
    for (const [name, tool] of [
      ['画面设定', 'image'],
      ['项目需求', 'brief'],
      ['配音', 'voice'],
      ['音乐', 'music'],
      ['导演', 'director'],
    ]) {
      fireEvent.click(btn("添加素材"))
      fireEvent.click(screen.getByText("项目与素材库"))
      fireEvent.click(btn(name))
      expect(p.onTool).toHaveBeenLastCalledWith(tool)
    }
  })

  test('compact touch pan and shot drag leave stationary media alone; media still moves and refreshes', () => {
    vi.mocked(HTMLElement.prototype.getBoundingClientRect).mockReturnValue(
      new DOMRect(0, 0, 390, 844),
    )
    let labels = 0
    const media: CanvasMedia[] = Array.from({ length: 48 }, (_, i) => ({
      key: `note:${i}`,
      kind: 'note',
      origin: 'note',
      resource: `note:${i}`,
      status: '本标签页',
      get label() {
        labels++
        return `便签${i}`
      },
    }))
    const p = props()
    const { rerender } = render(<StudioCanvas {...p} media={media} />)
    expect(shot('note:0')).toHaveTextContent('便签0')
    const initial = world()
    labels = 0
    const touch = { pointerType: 'touch', pointerId: 1, clientX: 80, clientY: 200 }
    fireEvent.pointerDown(viewport(), touch)
    fireEvent.pointerMove(viewport(), { ...touch, clientX: 130 })
    fireEvent.pointerUp(viewport(), touch)
    expect(world()).not.toBe(initial)
    expect.soft(labels).toBe(0)
    labels = 0
    fireEvent.pointerDown(shot('s0'), touch)
    fireEvent.pointerMove(viewport(), { ...touch, clientX: 130 })
    expect(shot('s0').style.left).not.toBe('0px')
    expect.soft(labels).toBe(0)
    fireEvent.pointerCancel(viewport(), touch)
    const left = shot('note:0').style.left
    drag(shot('note:0'), 60, 120, 100, 120)
    expect(shot('note:0').style.left).not.toBe(left)
    expect(p.onSelect).toHaveBeenLastCalledWith(['note:0'])
    const updated = [{ ...media[0], label: '已更新' }, ...media.slice(1)]
    rerender(<StudioCanvas {...p} media={updated} selected={['note:0']} />)
    expect(shot('note:0')).toHaveTextContent('已更新')
    expect(shot('note:0')).toHaveAttribute('data-selected', 'true')
  })

  test('mixed references resolve in selection order with linear reads, not again on wheel zoom', async () => {
    vi.spyOn(studioApi, 'blobTicket').mockImplementation(async (_, sha) => ({
      url: `/image/${sha}`,
      expiresInSeconds: 900,
    }))
    const flow = vi.fn()
    const p = { ...props({ ...project, takes: [take(0), take(1)] }), actions: { flow } }
    let reads = 0
    const media: CanvasMedia[] = Array.from({ length: 64 }, (_, i) => ({
      get key() {
        reads++
        return `asset:${i}`
      },
      kind: i === 3 ? 'video' : 'image',
      origin: 'asset',
      label: `素材${i}`,
      resource: `a${i}`,
      status: '参考',
      sha: i === 2 || i === 3 || i === 41 ? `sha${i}` : null,
    }))
    const { rerender } = render(<StudioCanvas {...p} media={media} />)
    await waitFor(() =>
      expect(shot('asset:2').querySelector('img')).toHaveAttribute('src', '/image/sha2'),
    )
    const selected = [...media.map((m) => m.key).reverse(), 's1']
    selected.splice(30, 0, 's0')
    reads = 0
    rerender(<StudioCanvas {...p} media={media} selected={selected} />)
    // Count real key reads (including React tile props) instead of timing a loaded CI host.
    expect.soft(reads).toBeLessThan(media.length * 10)
    const initial = world()
    reads = 0
    fireEvent.wheel(viewport(), { deltaY: -50, clientX: 400, clientY: 250 })
    expect(world()).not.toBe(initial)
    expect.soft(reads).toBe(0)
    fireEvent.click(btn('参考生视频'))
    expect(flow).toHaveBeenCalledWith({
      draft: { mode: 'r2v', sources: [{ assetId: 'a41' }, { takeId: 't0' }, { assetId: 'a2' }] },
    })
    const withoutImage = media.map((m) => (m.resource === 'a41' ? { ...m, sha: null } : m))
    rerender(<StudioCanvas {...p} media={withoutImage} selected={selected} />)
    expect(shot('asset:41').querySelector('img')).toBeNull()
    fireEvent.click(btn('改图'))
    expect(flow).toHaveBeenLastCalledWith({
      draft: { mode: 'i2i', sources: [{ takeId: 't0' }, { assetId: 'a2' }] },
    })
  })

  test('marquee, shift toggle, group movement, undo, redo and auto-arrange', () => {
    const p = props()
    function Controlled() {
      const [selected, onSelect] = useState<string[]>([])
      return <StudioCanvas {...p} selected={selected} onSelect={onSelect} />
    }
    render(<Controlled />)
    drag(viewport(), 70, 100, 410, 200)
    expect(first()).toHaveAttribute('aria-pressed', 'true')
    expect(btn(/^镜头 02/)).toHaveAttribute('aria-pressed', 'true')
    expect(btn(/^镜头 03/)).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(first(), { shiftKey: true })
    expect(first()).toHaveAttribute('aria-pressed', 'false')
    fireEvent.click(first(), { shiftKey: true })
    drag(first(), 100, 150, 194, 197)
    expect(Number.parseFloat(shot('s0').style.left)).toBeCloseTo(102.4)
    expect(Number.parseFloat(shot('s1').style.left)).toBeCloseTo(454.4)
    expect(shot('s2').style.left).toBe('704px')
    fireEvent.click(btn('撤销'))
    expect(shot('s0').style.left).toBe('0px')
    fireEvent.click(btn('重做'))
    expect(Number.parseFloat(shot('s0').style.left)).toBeCloseTo(102.4)
    fireEvent.click(btn('自动整理'))
    expect(shot('s0').style.left).toBe('0px')
    fireEvent.keyDown(viewport(), { key: 'z', ctrlKey: true })
    expect(Number.parseFloat(shot('s0').style.left)).toBeCloseTo(102.4)
  })

  test('positions survive remount, never leak to another account or project; cancel does not write', () => {
    const p = props()
    const key = layoutKey(token('101'), project.project.id)!
    localStorage.setItem(key, 'bad json')
    expect(readLayout(key)).toBeNull()
    expect(layoutKey('opaque', 'p')).toBeNull()
    const mounted = render(<StudioCanvas {...p} />)
    fireEvent.pointerDown(first(), { pointerId: 2, clientX: 100, clientY: 200 })
    fireEvent.pointerMove(viewport(), { pointerId: 2, clientX: 250, clientY: 250 })
    fireEvent.pointerCancel(viewport(), { pointerId: 2 })
    expect(shot('s0').style.left).toBe('0px')
    expect(btn('撤销')).toBeDisabled()
    drag(first(), 100, 200, 200, 210)
    const moved = shot('s0').style.left
    expect(readLayout(key)?.get('s0')?.x).toBeGreaterThan(100)
    expect(localStorage.getItem(key)).not.toContain('画面')
    mounted.unmount()
    const again = render(<StudioCanvas {...props()} />)
    expect(shot('s0').style.left).toBe(moved)
    again.rerender(<StudioCanvas {...props(project, '102')} />)
    expect(shot('s0').style.left).toBe('0px')
    again.rerender(
      <StudioCanvas {...props({ ...project, project: { ...project.project, id: 'other' } })} />,
    )
    expect(shot('s0').style.left).toBe('0px')
  })

  test('explicit focus once per seq, pan exits follow, pinch and fit leave history intact', () => {
    const p = props()
    const focus = { id: 's4', seq: 1 }
    const { rerender } = render(<StudioCanvas {...p} />)
    const grid = world()
    fireEvent.click(btn('跟随导演'))
    expect(p.onFollow).toHaveBeenCalledWith(true)
    rerender(<StudioCanvas {...p} focus={focus} />)
    const focused = world()
    expect(focused).not.toBe(grid)
    rerender(<StudioCanvas {...p} follow focus={focus} />)
    fireEvent.click(btn('移动画布'))
    drag(viewport(), 200, 200, 400, 400)
    const panned = world()
    expect(panned).not.toBe(focused)
    expect(p.onFollow).toHaveBeenLastCalledWith(false)
    rerender(<StudioCanvas {...p} focus={{ ...focus }} />)
    expect(world()).toBe(panned)
    rerender(<StudioCanvas {...p} focus={{ ...focus, seq: 2 }} />)
    expect(world()).toBe(focused)
    const touch = (pointerId: number, clientX: number) => ({
      pointerType: 'touch',
      pointerId,
      clientX,
      clientY: 150,
    })
    fireEvent.pointerDown(viewport(), touch(1, 100))
    fireEvent.pointerDown(viewport(), touch(2, 200))
    fireEvent.pointerMove(viewport(), touch(2, 300))
    fireEvent.pointerUp(viewport(), touch(2, 300))
    fireEvent.pointerUp(viewport(), touch(1, 100))
    expect(world()).toContain('scale(2.9)')
    fireEvent.click(btn('适应画布'))
    expect(world()).toBe(grid)
    fireEvent.wheel(viewport(), { deltaY: -20, clientX: 500, clientY: 200 })
    expect(world()).not.toBe(grid)
    expect(btn('撤销')).toBeDisabled()
  })

  test('resize reflows a located card, but cannot replay a jump over manual camera controls', () => {
    let resize!: () => void
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback }
      observe() {}
      disconnect() {}
    })
    const p = props()
    const ids = project.shots.map((shot) => shot.id)
    const jump = (seq: number, id = 's4') =>
      <StudioCanvas {...p} selected={[id]} focus={{ id: 's4', seq }} />
    const { rerender } = render(jump(1))
    const measure = (width: number) => {
      const box = { width, height: 700, compact: width < 640 }
      vi.mocked(HTMLElement.prototype.getBoundingClientRect)
        .mockReturnValue(new DOMRect(0, 0, width, box.height))
      act(() => resize())
      return { box, grid: arrange(ids, box, null) }
    }
    const transform = (c: { x: number; y: number; k: number }) =>
      `translate(${c.x}px, ${c.y}px) scale(${c.k})`
    for (const width of [390, 320, 1053]) {
      const { box, grid } = measure(width)
      expect(world()).toBe(transform(locate(grid.get('s4')!, box)))
    }
    fireEvent.click(btn('移动画布'))
    drag(viewport(), 160, 200, 213, 230)
    const panned = world()
    measure(950)
    expect(world()).toBe(panned)
    rerender(jump(2))
    fireEvent.click(btn('放大'))
    const zoomed = world()
    measure(900)
    expect(world()).toBe(zoomed)
    rerender(jump(3))
    rerender(jump(3, 's1'))
    const { grid, box } = measure(390)
    expect(world()).toBe(transform(fitCamera(grid, box)))
    rerender(jump(4))
    fireEvent.click(btn('适应画布'))
    const next = measure(820)
    expect(world()).toBe(transform(fitCamera(next.grid, next.box)))
  })

  test('six-shot desktop geometry, gap filling and zoom anchor', () => {
    const ids = project.shots.map((s) => s.id)
    const grid = arrange(ids, size, null)
    expect(grid.get('s3')).toEqual({ x: 0, y: 249 })
    const fit = fitCamera(grid, size)
    expect(fit.x).toBe(83)
    expect(Math.round(fit.k * 100)).toBe(92)
    const point = { x: 400, y: 225 }
    const zoom = zoomAt(fit, point, point, 2, fit.k)
    expect((point.x - zoom.x) / zoom.k).toBeCloseTo((point.x - fit.x) / fit.k)
    expect(arrange(['new', 's0'], size, grid).get('new')).not.toEqual(grid.get('s0'))
  })
})

test('a candidate is a movable canvas source, not an adopted take; actions resolve to real resource IDs', () => {
  vi.spyOn(studioApi,'blobTicket').mockResolvedValue({url:'/test-image',expiresInSeconds:900})
  const v:StudioProjectView={...project,assets:[{
    id:'image-id',kind:'reference',name:'日落',locked:false,blobSha:'source',descriptor:null,voiceId:null,
    createdAt:'',meta:{source:'google_flow',flow:{mode:'t2i',targetShotId:'s0'},mime:'image/png'},
  }]}
  const media=canvasMedia(v)
  const flow=vi.fn()
  const p=props(v)
  const {rerender}=render(<StudioCanvas {...p} media={media} actions={{flow}}/>)
  expect(btn('图片 · 日落')).toHaveAttribute('aria-pressed','false')
  expect(screen.queryByRole('group',{name:'所选元素操作'})).toBeNull()
  fireEvent.click(btn('图片 · 日落'))
  expect(p.onSelect).toHaveBeenCalledWith(['asset:image-id'])
  rerender(<StudioCanvas {...p} media={media} selected={['asset:image-id']} actions={{flow}}/>)
  fireEvent.click(btn('图生视频'))
  expect(flow).toHaveBeenCalledWith({draft:{mode:'i2v',sources:[{assetId:'image-id'}],targetShotId:'s0'}})
  expect(v.shots[0].activeTakeId).toBeNull()
})

test('active Flow adoption folds only its own tile; a version switch restores it without losing the library', () => {
  const asset = {
    id: 'picked',
    kind: 'reference' as const,
    name: '星空',
    locked: false,
    blobSha: 'same',
    descriptor: null,
    voiceId: null,
    createdAt: '',
    meta: { source: 'google_flow', flow: { mode: 't2v', targetShotId: 's0' }, mime: 'video/mp4' },
  }
  const take: StudioTake = {
    id: 't',
    sourceAssetId: asset.id,
    ownerId: 's0',
    ownerKind: 'shot_video',
    version: 1,
    provider: 'flow-video',
    model: 'omni-1.2-flash',
    op: 'video.from_text',
    status: 'succeeded',
    blobSha: 'same',
    errorCode: null,
    costCredits: '0',
    qa: null,
    createdAt: '',
    finishedAt: '',
  }
  const v = {
    ...project,
    shots: [{ ...project.shots[0]!, activeTakeId: 't' }],
    assets: [asset, { ...asset, id: 'other' }],
    takes: [take],
  }
  expect(canvasMedia(v).map((x) => x.resource)).toEqual(['other'])
  expect(v.assets).toHaveLength(2)
  expect(canvasMedia({ ...v, shots: project.shots }).map((x) => x.resource)).toEqual([
    'picked',
    'other',
  ])
  expect(canvasMedia({ ...v, takes: [{ ...take, ownerId: 's2' }] })).toHaveLength(2)
  expect(
    canvasMedia({
      ...v,
      shots: [{ ...project.shots[0]!, spec: { frameTakeId: 't' } }],
      takes: [{ ...take, ownerKind: 'shot_frame' }],
    }),
  ).toHaveLength(1)
})
