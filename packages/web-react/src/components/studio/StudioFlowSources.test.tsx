import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { __resetBlobTickets } from '../../hooks/useBlobUrl'
import { createMemoryAuthSession } from '../../lib/authSession'
import { studioApi } from '../../lib/studio/api'
import type { FlowDraft, FlowMode } from '../../lib/studio/flow'
import type { StudioAsset, StudioProjectView, StudioTake } from '../../lib/studio/types'
import {
  FLOW_SOURCE_MAX_BYTES,
  StudioFlowSources,
  type StudioFlowSourcesProps,
} from './StudioFlowSources'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  __resetBlobTickets()
})

const sha = (ch: string) => ch.repeat(64)

function makeAsset(overrides: Partial<StudioAsset> & { id: string }): StudioAsset {
  return {
    kind: 'upload',
    name: overrides.id,
    locked: false,
    descriptor: null,
    blobSha: sha(overrides.id[0] ?? 'a'),
    voiceId: null,
    meta: { mime: 'image/png' },
    createdAt: '2026-12-12T00:00:00Z',
    ...overrides,
  }
}

function makeTake(overrides: Partial<StudioTake> & { id: string; ownerId: string }): StudioTake {
  return {
    ownerKind: 'shot_frame',
    version: 1,
    provider: 'flow-image',
    model: 'nano3',
    op: 'image.generate',
    status: 'succeeded',
    errorCode: null,
    costCredits: '10',
    qa: null,
    blobSha: sha(overrides.id[0] ?? 'f'),
    createdAt: '2026-12-12T00:00:00Z',
    finishedAt: '2026-12-12T00:01:00Z',
    ...overrides,
  }
}

function makeView(overrides?: Partial<StudioProjectView>): StudioProjectView {
  return {
    project: {
      id: 'p1',
      title: '海岸公路',
      brief: '拍一段黄昏公路',
      status: 'running',
      autonomy: 'confirm',
      aspect: '16:9',
      fps: 24,
      targetSec: 30,
      budgetCredits: '500',
      spentCredits: '20',
      reservedCredits: '0',
      settings: {},
      rev: 1,
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:00:00Z',
    },
    shots: [
      { id: 's1', ordinal: 0, spec: { title: '开场远景' }, status: 'ready', activeTakeId: 't1-v2' },
      {
        id: 's2',
        ordinal: 1,
        spec: { title: '海浪特写' },
        status: 'generating',
        activeTakeId: null,
      },
    ],
    lines: [],
    assets: [
      makeAsset({
        id: 'a-char',
        kind: 'character',
        name: '主角红狐',
        locked: true,
        blobSha: sha('1'),
        meta: {},
      }),
      makeAsset({
        id: 'a-upload-img',
        kind: 'upload',
        name: '海边参考.png',
        blobSha: sha('2'),
        meta: { mime: 'image/png', bytes: 2048 },
      }),
      makeAsset({
        id: 'a-flow-img',
        kind: 'reference',
        name: 'Flow概念图',
        blobSha: sha('3'),
        meta: {
          source: 'google_flow',
          mime: 'image/webp',
          flow: {
            mode: 't2i',
            prompt: '夕阳',
            aspect: '16:9',
            model: 'nano3',
            sources: [],
            requestId: 'r1',
            maxCredits: 10,
          },
        },
      }),
      // Excluded assets: voice, audio upload, video upload, Flow video (with/without mime), incomplete
      makeAsset({
        id: 'a-voice',
        kind: 'voice',
        name: '旁白音色',
        blobSha: sha('4'),
        voiceId: 'v-1',
        meta: {},
      }),
      makeAsset({
        id: 'a-audio-up',
        kind: 'upload',
        name: '克隆录音.mp3',
        blobSha: sha('5'),
        meta: { mime: 'audio/mpeg' },
      }),
      makeAsset({
        id: 'a-video-up',
        kind: 'upload',
        name: '参考视频.mp4',
        blobSha: sha('6'),
        meta: { mime: 'video/mp4' },
      }),
      makeAsset({
        id: 'a-flow-vid',
        kind: 'reference',
        name: 'Flow成品视频',
        blobSha: sha('7'),
        meta: {
          source: 'google_flow',
          mime: 'video/mp4',
          flow: {
            mode: 'i2v',
            prompt: '推进镜头',
            aspect: '16:9',
            model: 'omni-1.2-flash',
            sources: [],
            requestId: 'r2',
            maxCredits: 150,
          },
        },
      }),
      makeAsset({
        id: 'a-flow-vid-nomime',
        kind: 'reference',
        name: 'Flow无MIME视频',
        blobSha: sha('8'),
        meta: {
          source: 'google_flow',
          flow: {
            mode: 't2v',
            prompt: '海风',
            aspect: '16:9',
            model: 'veo-lite',
            sources: [],
            requestId: 'r3',
            maxCredits: 100,
          },
        },
      }),
      makeAsset({
        id: 'a-pending-bible',
        kind: 'scene',
        name: '未完成场景图',
        blobSha: null,
        meta: {},
      }),
      makeAsset({
        id: 'a-pending-flow',
        kind: 'reference',
        name: '生成中Flow图',
        blobSha: null,
        meta: {
          source: 'google_flow',
          flow: {
            mode: 't2i',
            prompt: '海岸',
            aspect: '16:9',
            model: 'nano3',
            sources: [],
            requestId: 'r4',
            maxCredits: 10,
          },
        },
      }),
    ],
    takes: [
      makeTake({ id: 't1-v1', ownerId: 's1', version: 1, blobSha: sha('a') }),
      makeTake({ id: 't1-v2', ownerId: 's1', version: 2, blobSha: sha('b') }),
      // Excluded takes: shot_video, running/failed/no-blob shot_frame, audio/music/bible/final
      makeTake({
        id: 't1-vid',
        ownerId: 's1',
        ownerKind: 'shot_video',
        version: 1,
        blobSha: sha('c'),
      }),
      makeTake({
        id: 't2-run',
        ownerId: 's2',
        ownerKind: 'shot_frame',
        status: 'running',
        blobSha: sha('d'),
      }),
      makeTake({
        id: 't2-fail',
        ownerId: 's2',
        ownerKind: 'shot_frame',
        status: 'failed',
        blobSha: sha('e'),
      }),
      makeTake({
        id: 't2-empty',
        ownerId: 's2',
        ownerKind: 'shot_frame',
        status: 'succeeded',
        blobSha: null,
      }),
      makeTake({
        id: 't-music',
        ownerId: 'p1',
        ownerKind: 'music',
        status: 'succeeded',
        blobSha: sha('9'),
      }),
    ],
    events: [],
    ...overrides,
  }
}

function makeProps(overrides?: Partial<StudioFlowSourcesProps>): StudioFlowSourcesProps {
  return {
    auth: createMemoryAuthSession(vi.fn(), 'test-token'),
    view: makeView(),
    sources: [],
    onChange: vi.fn(),
    mode: 'i2i',
    max: 4,
    onRefresh: vi.fn(),
    onBusyChange: vi.fn(),
    ...overrides,
  }
}

function sizedFile(name: string, type: string, size: number): File {
  const file = new File([new Uint8Array(1)], name, { type })
  Object.defineProperty(file, 'size', { value: size })
  return file
}

describe('StudioFlowSources', () => {
  test('renders nothing for t2i, t2v, or max <= 0', () => {
    const p = makeProps({ mode: 't2i', max: 7 })
    const { container, rerender } = render(<StudioFlowSources {...p} />)
    expect(container).toBeEmptyDOMElement()

    rerender(<StudioFlowSources {...p} mode="t2v" max={7} />)
    expect(container).toBeEmptyDOMElement()

    rerender(<StudioFlowSources {...p} mode="i2i" max={0} />)
    expect(container).toBeEmptyDOMElement()
  })

  test('filters project image assets and succeeded shot first-frame takes with real MediaThumb tickets', async () => {
    vi.spyOn(studioApi, 'blobTicket').mockImplementation(async (_auth, hash) => ({
      url: `/signed/${hash.slice(0, 6)}`,
      expiresInSeconds: 900,
    }))
    render(<StudioFlowSources {...makeProps({ mode: 'r2v', max: 7 })} />)

    // Eligible project image assets are shown
    expect(screen.getByRole('button', { name: '主角红狐' })).toBeVisible()
    expect(screen.getByRole('button', { name: '海边参考.png' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Flow概念图' })).toBeVisible()

    // Excluded audio, video, and incomplete assets are absent
    for (const excluded of [
      '旁白音色',
      '克隆录音.mp3',
      '参考视频.mp4',
      'Flow成品视频',
      'Flow无MIME视频',
      '未完成场景图',
      '生成中Flow图',
    ]) {
      expect(screen.queryByText(excluded)).toBeNull()
    }

    // Eligible succeeded shot_frame takes for s1 (v2 active first, then v1); s2 has no completed frame
    expect(screen.getByRole('button', { name: '镜头 01 · 开场远景 首帧 v2' })).toBeVisible()
    expect(screen.getByRole('button', { name: '镜头 01 · 开场远景 首帧 v1' })).toBeVisible()
    expect(screen.queryByText(/镜头 02/)).toBeNull()

    // Real MediaThumb images load through blobTicket and no video elements render
    await waitFor(() => {
      const imgs = document.querySelectorAll('img')
      expect(imgs.length).toBeGreaterThanOrEqual(5)
      expect(imgs[0]).toHaveAttribute('src', '/signed/111111')
    })
    expect(document.querySelector('video')).toBeNull()

    // Source group filter toggles between assets and shot frames
    fireEvent.click(screen.getByRole('button', { name: '镜头首帧 (2)' }))
    expect(screen.queryByRole('button', { name: '主角红狐' })).toBeNull()
    expect(screen.getByRole('button', { name: '镜头 01 · 开场远景 首帧 v2' })).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: '项目图片 (3)' }))
    expect(screen.getByRole('button', { name: '主角红狐' })).toBeVisible()
    expect(screen.queryByRole('button', { name: '镜头 01 · 开场远景 首帧 v2' })).toBeNull()
  })

  test('i2v enforces max 2, labels first/last frames, swaps frames, and promotes last on delete', () => {
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: '/signed/ok',
      expiresInSeconds: 900,
    })
    const onChangeSpy = vi.fn()
    const base = makeProps({ mode: 'i2v', max: 7 })
    function Controlled() {
      const [sources, setSources] = useState<FlowDraft['sources']>([])
      return (
        <StudioFlowSources
          {...base}
          sources={sources}
          onChange={(next) => {
            onChangeSpy(next)
            setSources(next)
          }}
        />
      )
    }

    render(<Controlled />)
    expect(screen.getByText('0 / 2')).toBeVisible()
    expect(screen.getByText('首帧（必填）')).toBeVisible()
    expect(screen.getByText('尾帧（可选）')).toBeVisible()
    const swapBtn = screen.getByRole('button', { name: '互换首尾帧' })
    expect(swapBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '主角红狐' }))
    expect(onChangeSpy).toHaveBeenLastCalledWith([{ assetId: 'a-char' }])
    expect(swapBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: '镜头 01 · 开场远景 首帧 v2' }))
    expect(onChangeSpy).toHaveBeenLastCalledWith([{ assetId: 'a-char' }, { takeId: 't1-v2' }])
    expect(screen.getByText('2 / 2')).toBeVisible()
    expect(swapBtn).toBeEnabled()

    // At i2v max (2), unselected candidates and upload button are disabled, selected stay toggleable
    expect(screen.getByRole('button', { name: '海边参考.png' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '上传图片' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '主角红狐（已选 首帧）' })).toBeEnabled()
    expect(
      screen.getByRole('button', { name: '镜头 01 · 开场远景 首帧 v2（已选 尾帧）' }),
    ).toBeEnabled()

    // Swap first and last frames
    fireEvent.click(swapBtn)
    expect(onChangeSpy).toHaveBeenLastCalledWith([{ takeId: 't1-v2' }, { assetId: 'a-char' }])
    expect(
      screen.getByRole('button', { name: '镜头 01 · 开场远景 首帧 v2（已选 首帧）' }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: '主角红狐（已选 尾帧）' })).toBeVisible()

    // Deleting the first frame promotes the former last frame to first frame
    fireEvent.click(screen.getByRole('button', { name: '移除首帧（镜头 01 · 开场远景）' }))
    expect(onChangeSpy).toHaveBeenLastCalledWith([{ assetId: 'a-char' }])
    expect(screen.getByRole('button', { name: '主角红狐（已选 首帧）' })).toBeVisible()
    expect(screen.getByRole('button', { name: '海边参考.png' })).toBeEnabled()
  })

  test('multi-image modes preserve order, support reorder, delete, clear, and enforce max', () => {
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: '/signed/ok',
      expiresInSeconds: 900,
    })
    const onChangeSpy = vi.fn()
    const base = makeProps({ mode: 'r2v', max: 3 })
    function Controlled() {
      const [sources, setSources] = useState<FlowDraft['sources']>([
        { assetId: 'a-char' },
        { assetId: 'a-upload-img' },
        { takeId: 't1-v2' },
      ])
      return (
        <StudioFlowSources
          {...base}
          sources={sources}
          onChange={(next) => {
            onChangeSpy(next)
            setSources(next)
          }}
        />
      )
    }

    render(<Controlled />)
    const orderList = screen.getByRole('list', { name: '已选素材顺序' })
    expect(within(orderList).getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText('3 / 3')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Flow概念图' })).toBeDisabled()

    // Boundary move buttons disabled
    expect(screen.getByRole('button', { name: '前移第 1 张（主角红狐）' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '后移第 3 张（镜头 01 · 开场远景）' })).toBeDisabled()

    // Move #1 down -> [a-upload-img, a-char, t1-v2]
    fireEvent.click(screen.getByRole('button', { name: '后移第 1 张（主角红狐）' }))
    expect(onChangeSpy).toHaveBeenLastCalledWith([
      { assetId: 'a-upload-img' },
      { assetId: 'a-char' },
      { takeId: 't1-v2' },
    ])

    // Move #3 up -> [a-upload-img, t1-v2, a-char]
    fireEvent.click(screen.getByRole('button', { name: '前移第 3 张（镜头 01 · 开场远景）' }))
    expect(onChangeSpy).toHaveBeenLastCalledWith([
      { assetId: 'a-upload-img' },
      { takeId: 't1-v2' },
      { assetId: 'a-char' },
    ])

    // Delete #2 -> [a-upload-img, a-char] and unlocks 3rd slot
    fireEvent.click(screen.getByRole('button', { name: '移除第 2 张（镜头 01 · 开场远景）' }))
    expect(onChangeSpy).toHaveBeenLastCalledWith([
      { assetId: 'a-upload-img' },
      { assetId: 'a-char' },
    ])
    expect(screen.getByRole('button', { name: 'Flow概念图' })).toBeEnabled()

    // Clear all
    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    expect(onChangeSpy).toHaveBeenLastCalledWith([])
  })

  test('validates local upload type and 10 MiB limit, uploads via studioApi.uploadAsset, and displays failures', async () => {
    const uploadedAsset = makeAsset({
      id: 'a-new',
      kind: 'upload',
      name: '新上传.webp',
      blobSha: sha('f'),
      meta: { mime: 'image/webp', bytes: FLOW_SOURCE_MAX_BYTES },
    })
    let failNextUpload = false
    const fetchSpy = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/blobs/')) {
        return Response.json({
          url: `/signed/${url.split('/blobs/')[1]?.slice(0, 6)}`,
          expiresInSeconds: 900,
        })
      }
      if (url === '/api/studio/projects/p1/uploads') {
        if (failNextUpload) {
          return Response.json(
            { error: { code: 'STUDIO_QUOTA', message: 'quota exceeded' } },
            { status: 409 },
          )
        }
        return Response.json({ asset: uploadedAsset }, { status: 201 })
      }
      throw new Error(`unexpected fetch ${url} ${init?.method}`)
    })
    vi.stubGlobal('fetch', fetchSpy)

    const onChange = vi.fn()
    const onRefresh = vi.fn()
    const onBusyChange = vi.fn()
    const base = makeProps({ mode: 'i2i', max: 3, onRefresh, onBusyChange })
    function Controlled() {
      const [sources, setSources] = useState<FlowDraft['sources']>([])
      return (
        <StudioFlowSources
          {...base}
          sources={sources}
          onChange={(next) => {
            onChange(next)
            setSources(next)
          }}
        />
      )
    }

    render(<Controlled />)
    const input = screen.getByLabelText('上传本地图片') as HTMLInputElement

    // Reject unsupported type before hitting network
    fireEvent.change(input, {
      target: { files: [sizedFile('anim.gif', 'image/gif', 1024)] },
    })
    expect(screen.getByRole('alert')).toHaveTextContent('仅支持 PNG、JPG、WebP 图片')
    expect(onBusyChange).not.toHaveBeenCalled()
    expect(fetchSpy.mock.calls.some(([u]) => u === '/api/studio/projects/p1/uploads')).toBe(false)

    // Reject > 10 MiB before hitting network
    fireEvent.change(input, {
      target: { files: [sizedFile('huge.png', 'image/png', FLOW_SOURCE_MAX_BYTES + 1)] },
    })
    expect(screen.getByRole('alert')).toHaveTextContent('图片不能超过 10 MiB')
    expect(onBusyChange).not.toHaveBeenCalled()
    expect(fetchSpy.mock.calls.some(([u]) => u === '/api/studio/projects/p1/uploads')).toBe(false)

    // Accept exact 10 MiB WebP via real studioApi.uploadAsset wire call
    const exactFile = sizedFile('新上传.webp', 'image/webp', FLOW_SOURCE_MAX_BYTES)
    fireEvent.change(input, { target: { files: [exactFile] } })

    await waitFor(() => expect(onChange).toHaveBeenCalledWith([{ assetId: 'a-new' }]))
    expect(onRefresh).toHaveBeenCalledOnce()
    expect(onBusyChange.mock.calls).toEqual([[true], [false]])
    const uploadCall = fetchSpy.mock.calls.find(([u]) => u === '/api/studio/projects/p1/uploads')
    expect(uploadCall?.[1]).toMatchObject({
      method: 'POST',
      body: exactFile,
      headers: expect.objectContaining({
        'content-type': 'image/webp',
        'x-filename': encodeURIComponent('新上传.webp'),
      }),
    })
    // Immediate local thumbnail preview before view.assets refreshes
    await waitFor(() => {
      const orderList = screen.getByRole('list', { name: '已选素材顺序' })
      expect(orderList.querySelector('img')).toHaveAttribute('src', '/signed/ffffff')
    })

    // Server failure displays Chinese studioErrorText and releases busy
    failNextUpload = true
    fireEvent.change(input, {
      target: { files: [sizedFile('quota.jpg', 'image/jpeg', 2048)] },
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('工作台存储空间已满')
    expect(onChange).toHaveBeenCalledTimes(1)
    expect(onRefresh).toHaveBeenCalledTimes(1)
    expect(onBusyChange.mock.calls).toEqual([[true], [false], [true], [false]])

    fireEvent.click(screen.getByRole('button', { name: '关闭错误提示' }))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  test.each(['mode-t2v', 'mode-r2v', 'project', 'session', 'epoch', 'unmount'] as const)(
    'never writes to switched form or identity when upload settles after %s',
    async (change) => {
      vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
        url: '/signed/ok',
        expiresInSeconds: 900,
      })
      let resolveUpload!: (asset: StudioAsset) => void
      const uploadSpy = vi.spyOn(studioApi, 'uploadAsset').mockImplementation(
        () =>
          new Promise<StudioAsset>((resolve) => {
            resolveUpload = resolve
          }),
      )

      const props = makeProps({ mode: 'i2v', max: 2 })
      const { rerender, unmount } = render(<StudioFlowSources {...props} />)
      const input = screen.getByLabelText('上传本地图片') as HTMLInputElement

      fireEvent.change(input, {
        target: { files: [sizedFile('frame.png', 'image/png', 4096)] },
      })
      await waitFor(() => expect(uploadSpy).toHaveBeenCalledOnce())
      expect(props.onBusyChange).toHaveBeenCalledWith(true)

      if (change === 'unmount') {
        unmount()
      } else if (change === 'mode-t2v') {
        rerender(<StudioFlowSources {...props} mode="t2v" />)
      } else if (change === 'mode-r2v') {
        rerender(<StudioFlowSources {...props} mode="r2v" max={7} />)
      } else if (change === 'project') {
        const otherView = makeView()
        otherView.project = { ...otherView.project, id: 'p2' }
        rerender(<StudioFlowSources {...props} view={otherView} />)
      } else if (change === 'session') {
        rerender(
          <StudioFlowSources {...props} auth={createMemoryAuthSession(vi.fn(), 'other-user')} />,
        )
      } else if (change === 'epoch') {
        act(() => {
          props.auth.beginIdentity()
        })
      }

      // Busy lock is released immediately on transition
      expect(props.onBusyChange).toHaveBeenLastCalledWith(false)

      // Late upload response must not mutate switched form or identity
      await act(async () => {
        resolveUpload(makeAsset({ id: 'a-late', name: '迟到图片.png', blobSha: sha('e') }))
      })

      expect(props.onChange).not.toHaveBeenCalled()
      expect(props.onRefresh).not.toHaveBeenCalled()
      expect(props.onBusyChange).toHaveBeenCalledTimes(2)
      expect(screen.queryByText('迟到图片.png')).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
    },
  )

  test('ignores late upload rejection after mode switch without showing stale error', async () => {
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: '/signed/ok',
      expiresInSeconds: 900,
    })
    let rejectUpload!: (err: Error) => void
    vi.spyOn(studioApi, 'uploadAsset').mockImplementation(
      () =>
        new Promise<StudioAsset>((_resolve, reject) => {
          rejectUpload = reject
        }),
    )

    const props = makeProps({ mode: 'i2i', max: 4 })
    const { rerender } = render(<StudioFlowSources {...props} />)
    const input = screen.getByLabelText('上传本地图片') as HTMLInputElement

    fireEvent.change(input, {
      target: { files: [sizedFile('fail-late.jpg', 'image/jpeg', 4096)] },
    })
    await waitFor(() => expect(props.onBusyChange).toHaveBeenCalledWith(true))

    const nextMode: FlowMode = 'r2v'
    rerender(<StudioFlowSources {...props} mode={nextMode} />)
    expect(props.onBusyChange).toHaveBeenLastCalledWith(false)

    await act(async () => {
      rejectUpload(new Error('late network error'))
    })

    expect(screen.queryByRole('alert')).toBeNull()
    expect(props.onChange).not.toHaveBeenCalled()
    expect(props.onRefresh).not.toHaveBeenCalled()
    expect(props.onBusyChange).toHaveBeenCalledTimes(2)
  })
})
