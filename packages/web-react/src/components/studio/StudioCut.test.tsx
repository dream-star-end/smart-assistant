import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { __resetBlobTickets } from '../../hooks/useBlobUrl'
import { createMemoryAuthSession } from '../../lib/authSession'
import { shotCard } from '../../lib/studio/model'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import { StudioCut, type StudioCutProps } from './StudioCut'

vi.mock('../../lib/studio/api', () => ({
  studioApi: {
    blobTicket: async (_auth: unknown, sha: string) => ({
      url: `/ticket/${sha}`,
      expiresInSeconds: 900,
    }),
  },
}))

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  __resetBlobTickets()
})

function take(
  id: string,
  ownerKind: StudioTake['ownerKind'],
  ownerId: string,
  durationMs: number,
): StudioTake {
  return {
    id,
    ownerKind,
    ownerId,
    version: 1,
    provider: '',
    model: '',
    op: '',
    status: 'succeeded',
    errorCode: null,
    costCredits: '0',
    qa: null,
    blobSha: id,
    createdAt: '',
    finishedAt: null,
    durationMs,
  }
}

function props(): StudioCutProps {
  const view: StudioProjectView = {
    project: {
      id: 'project',
      title: '',
      brief: '',
      status: 'running',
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
    shots: [
      {
        id: 'b',
        ordinal: 1,
        spec: { title: '起跑', durationSec: 7 },
        status: 'ready',
        activeTakeId: 'video',
      },
      {
        id: 'a',
        ordinal: 0,
        spec: { title: '准备', durationSec: 3 },
        status: 'ready',
        activeTakeId: 'frame',
      },
    ],
    takes: [take('frame', 'shot_frame', 'a', 0), take('video', 'shot_video', 'b', 2000)],
    lines: [],
    events: [],
    assets: [],
  }
  return {
    auth: createMemoryAuthSession(() => {}),
    view,
    cards: view.shots.map((s) => shotCard(view, s)),
    selected: [],
    editing: false,
    preview: null,
    onEdit: vi.fn(),
    onOpenShot: vi.fn(),
    onSelect: vi.fn(),
    onTool: vi.fn(),
  }
}

const button = (name: string | RegExp) => screen.getByRole('button', { name })
const slider = () => screen.getByRole('slider', { name: '预览进度' }) as HTMLInputElement

describe('StudioCut', () => {
  test('uses server order and capped duration, selects, folds without losing position, enters editing and opens review', async () => {
    const p = props()
    function Host() {
      const [editing, setEditing] = useState(false)
      const [selected, setSelected] = useState<string[]>([])
      return (
        <StudioCut
          {...p}
          editing={editing}
          onEdit={setEditing}
          selected={selected}
          onSelect={setSelected}
        />
      )
    }
    render(<Host />)
    expect(screen.queryByText(/非成片/)).not.toBeInTheDocument()
    expect(screen.getAllByRole('button', { name: /^时间轴/ })[0]).toHaveAccessibleName(/准备/)
    expect(slider().max).toBe('5')
    fireEvent.click(button(/时间轴 .*起跑 · 2 秒/))
    expect(slider().value).toBe('3')
    expect(button(/时间轴 .*起跑/)).toHaveAttribute('aria-pressed', 'true')
    fireEvent.change(slider(), { target: { value: '1.5' } })
    expect(button(/时间轴 .*准备/)).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(button('收起时间轴'))
    expect(screen.queryByRole('slider')).toBeNull()
    fireEvent.click(button('展开时间轴'))
    expect(slider().value).toBe('1.5')
    fireEvent.click(button('聚焦剪辑'))
    expect(await screen.findByAltText('镜头静帧')).toHaveAttribute('src', '/ticket/frame')
    fireEvent.click(button('下一镜'))
    fireEvent.click(button('#2 起跑'))
    expect(p.onOpenShot).toHaveBeenCalledWith('b')
    fireEvent.click(button('添加配乐'))
    expect(p.onTool).toHaveBeenCalledWith('music')
    expect(screen.queryByLabelText('配乐原声波形')).toBeNull()
    expect(p.view.shots.map((s) => s.id)).toEqual(['b', 'a'])
  })

  test('starts the requested still only after load, hands off to real video, mutes, stops at end and replays by seq', async () => {
    const p = props()
    p.editing = true
    p.preview = { id: 'a', seq: 1 }
    let frame: FrameRequestCallback | undefined
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((fn) => {
      frame = fn
      return 1
    })
    const { rerender } = render(<StudioCut {...p} />)
    const still = await screen.findByAltText('镜头静帧')
    expect(slider().value).toBe('0')
    fireEvent.load(still)
    act(() => frame?.(performance.now() + 3100))
    const video = (await screen.findByLabelText('镜头视频')) as HTMLVideoElement
    expect(video).toHaveAttribute('src', '/ticket/video')
    expect(slider().value).toBe('3')
    fireEvent.loadedMetadata(video)
    expect(video.play).toHaveBeenCalled()
    fireEvent.click(button('静音'))
    expect(video.muted).toBe(true)
    video.currentTime = 0.75
    act(() => frame?.(performance.now() + 4000))
    expect(slider().value).toBe('3.75')
    fireEvent.ended(video)
    expect(slider().value).toBe('5')
    expect(button('播放')).toBeEnabled()
    rerender(<StudioCut {...p} preview={{ id: 'b', seq: 2 }} />)
    expect(slider().value).toBe('3')
    expect(video.currentTime).toBe(0)
    fireEvent.click(button('暂停'))
    expect(video.pause).toHaveBeenCalled()
    rerender(<StudioCut {...p} editing={false} preview={{ id: 'b', seq: 2 }} />)
    expect(screen.queryByLabelText('镜头视频')).toBeNull()
    expect(p.onEdit).not.toHaveBeenCalled()
    rerender(<StudioCut {...p} editing={false} preview={null} />)
    rerender(<StudioCut {...p} preview={{ id: 'a', seq: 2 }} />)
    expect(slider().value).toBe('0')
    expect(button('暂停')).toBeEnabled()
  })

  test('follows voice placement, seeks into the audio and detaches it on mute or project change', async () => {
    const p = props()
    p.view.lines = [
      {
        id: 'l',
        shotId: 'a',
        ordinal: 0,
        speakerAssetId: null,
        text: '开始',
        emotion: null,
        speed: null,
        status: 'ready',
        activeTakeId: 'speech',
      },
    ]
    p.view.takes.push(take('speech', 'line', 'l', 1000))
    p.editing = true
    const { rerender } = render(<StudioCut {...p} />)
    expect(screen.queryByLabelText('配音')).toBeNull()
    fireEvent.change(slider(), { target: { value: '0.65' } })
    const speech = (await screen.findByLabelText('配音')) as HTMLAudioElement
    expect(speech.currentTime).toBeCloseTo(0.5)
    expect(screen.getAllByText('开始')).toHaveLength(2)
    fireEvent.click(button('静音'))
    expect(speech).not.toBeInTheDocument()
    fireEvent.click(button('配音与字幕'))
    expect(p.onTool).toHaveBeenCalledWith('voice')
    rerender(<StudioCut {...p} view={{ ...p.view, project: { ...p.view.project, id: 'other' } }} />)
    await waitFor(() => expect(slider().value).toBe('0'))
    expect(screen.queryByLabelText('配音')).toBeNull()
  })

  test('empty view does not invent media or a playable timeline', () => {
    const p = props()
    render(<StudioCut {...p} cards={[]} view={{ ...p.view, shots: [], takes: [] }} />)
    expect(button('播放')).toBeDisabled()
    expect(screen.queryByRole('slider')).toBeNull()
    expect(screen.queryByRole('img')).toBeNull()
  })
})
