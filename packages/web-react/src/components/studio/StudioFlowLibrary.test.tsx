import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { __resetBlobTickets } from '../../hooks/useBlobUrl'
import { createMemoryAuthSession } from '../../lib/authSession'
import { StudioApiError, studioApi } from '../../lib/studio/api'
import type { FlowAsset, FlowGenerate } from '../../lib/studio/flow'
import type {
  StudioAsset,
  StudioProjectView,
  StudioStatus,
  StudioTake,
} from '../../lib/studio/types'
import { StudioFlowLibrary, type StudioFlowLibraryProps } from './StudioFlowLibrary'

afterEach(() => {
  cleanup()
  __resetBlobTickets()
  vi.restoreAllMocks()
})

function makeFlowAsset(
  id: string,
  flow: Partial<FlowGenerate> & Pick<FlowGenerate, 'mode' | 'prompt'>,
  extra?: Partial<Omit<FlowAsset, 'meta'>> & { mime?: string },
): FlowAsset {
  const { mime, ...rest } = extra ?? {}
  return {
    id,
    kind: 'reference',
    name: rest.name ?? `flow-${id}`,
    locked: false,
    descriptor: null,
    blobSha: rest.blobSha ?? null,
    voiceId: null,
    createdAt: rest.createdAt ?? '2026-12-10T10:00:00Z',
    ...rest,
    meta: {
      source: 'google_flow',
      ...(mime ? { mime } : {}),
      flow: {
        aspect: '16:9',
        model: flow.mode === 't2i' || flow.mode === 'i2i' ? 'imagen-4' : 'veo-3',
        sources: [],
        requestId: `req-${id}`,
        maxCredits: 40,
        ...flow,
      },
    },
  }
}

function makeTake(id: string, ownerId: string, overrides: Partial<StudioTake> = {}): StudioTake {
  return {
    id,
    ownerKind: 'bible',
    ownerId,
    version: 1,
    provider: 'flow-image',
    model: 'imagen-4',
    op: 'generate',
    status: 'succeeded',
    errorCode: null,
    costCredits: '12',
    qa: null,
    blobSha: `sha-${id}`,
    createdAt: '2026-12-10T10:00:05Z',
    finishedAt: '2026-12-10T10:00:20Z',
    ...overrides,
  }
}

function makeFixture(
  overrides: {
    status?: StudioStatus
    assets?: StudioAsset[]
    takes?: StudioTake[]
    selected?: string[]
    highlightId?: string | null
  } = {},
): StudioFlowLibraryProps {
  const view: StudioProjectView = {
    project: {
      id: 'proj-1',
      title: '海岸短片',
      brief: '傍晚的海岸公路',
      status: overrides.status ?? 'running',
      autonomy: 'confirm',
      aspect: '16:9',
      fps: 24,
      targetSec: 20,
      budgetCredits: '500',
      spentCredits: '80',
      reservedCredits: '20',
      settings: {},
      rev: 3,
      createdAt: '2026-12-10T09:00:00Z',
      updatedAt: '2026-12-10T10:00:00Z',
    },
    shots: [
      { id: 's1', ordinal: 0, spec: { title: '海面全景' }, status: 'ready', activeTakeId: 'tv1' },
      {
        id: 's2',
        ordinal: 1,
        spec: { title: '公路特写' },
        status: 'needs_user',
        activeTakeId: null,
      },
      { id: 's3', ordinal: 2, spec: { title: '灯塔远景' }, status: 'planned', activeTakeId: null },
    ],
    lines: [],
    assets: overrides.assets ?? [],
    takes: overrides.takes ?? [],
    events: [],
  }
  return {
    auth: createMemoryAuthSession(vi.fn(), 'token-1'),
    view,
    selected: overrides.selected ?? [],
    highlightId: overrides.highlightId ?? null,
    onRemix: vi.fn(),
    onApplied: vi.fn(),
    onRefresh: vi.fn(),
  }
}

describe('StudioFlowLibrary', () => {
  test('matches each asset to its newest take in one pass, keeping the first exact tie', () => {
    const assets = Array.from({ length: 12 }, (_, i) =>
      makeFlowAsset(`a${i}`, { mode: 't2i', prompt: `图片${i}` }),
    )
    const pending = { status: 'running', blobSha: null } as const
    let reads = 0
    const takes = [
      ...assets.map(({ id }) => makeTake(`old-${id}`, id, pending)),
      makeTake('invalid', 'a0', { version: 2, createdAt: 'invalid', ...pending }),
      makeTake('best', 'a0', { version: 2, status: 'failed', blobSha: null }),
      makeTake('same-time', 'a0', { version: 2, ...pending }),
      makeTake('later', 'a0', { createdAt: '2026-12-12T10:00:00Z', ...pending }),
    ].map((take) => ({
      ...take,
      get ownerKind() {
        reads++
        return take.ownerKind
      },
    }))
    const props = makeFixture({ assets, takes, highlightId: 'best' })
    const { container, rerender } = render(<StudioFlowLibrary {...props} />)
    const current = () => container.querySelector('[data-highlight="true"]')
    expect(current()).toHaveAttribute('data-flow-asset-id', 'a0')
    expect(current()).toHaveTextContent('生成失败')
    expect(screen.getAllByText('生成中')).toHaveLength(11)
    expect(reads).toBeLessThanOrEqual(takes.length * 2)

    const next = makeTake('new', 'a1', { ...pending, createdAt: '2026-12-13T10:00:00Z' })
    rerender(
      <StudioFlowLibrary
        {...props}
        view={{ ...props.view, takes: [...takes, next] }}
        highlightId="new"
      />,
    )
    expect(current()).toHaveAttribute('data-flow-asset-id', 'a1')
  })

  test('shares shot labels across cards without sharing their selection or keeping old titles', async () => {
    const assets = Array.from({ length: 8 }, (_, i) =>
      makeFlowAsset(`a${i}`, { mode: 't2i', prompt: `海岸${i}` }, { blobSha: `sha-${i}` }),
    )
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: 'https://blob.test/img',
      expiresInSeconds: 900,
    })
    const props = makeFixture({ assets })
    let reads = 0
    const first = props.view.shots[0]!
    const shots = [
      {
        ...first,
        spec: {
          get title() {
            reads++
            return '海面'
          },
        },
      },
      ...props.view.shots.slice(1),
    ]
    const view = { ...props.view, shots }
    const { rerender } = render(<StudioFlowLibrary {...props} view={view} />)
    await screen.findAllByRole('img')
    const selects = screen.getAllByLabelText('目标镜头')
    expect(selects).toHaveLength(assets.length)
    fireEvent.change(selects[0]!, { target: { value: 's1' } })
    expect(selects[0]).toHaveDisplayValue('#1 海面')
    expect(selects[1]).toHaveValue('')
    expect(reads).toBeLessThanOrEqual(2)

    rerender(<StudioFlowLibrary {...props} />)
    expect(selects[0]).toHaveDisplayValue('#1 海面全景')
    expect(selects[1]).toHaveValue('')
  })

  test('filters Flow assets, pairs bible takes, sorts newest-first, renders img/video with controls, cost, status, download and preview', async () => {
    const imgAsset = makeFlowAsset(
      'a-img',
      { mode: 't2i', prompt: '金色夕阳下的木质灯塔', model: 'imagen-4', aspect: '16:9' },
      { createdAt: '2026-12-10T10:00:00Z', mime: 'image/webp' },
    )
    const vidAsset = makeFlowAsset(
      'a-vid',
      {
        mode: 't2v',
        prompt: '海浪拍打黑色礁石，慢动作航拍',
        model: 'veo-3',
        aspect: '16:9',
        durationSec: 6,
      },
      { createdAt: '2026-12-10T12:00:00Z', mime: 'video/mp4' },
    )
    const failAsset = makeFlowAsset(
      'a-fail',
      { mode: 'i2v', prompt: '暴风雨中的渔船', model: 'veo-3', maxCredits: 60 },
      { createdAt: '2026-12-10T11:00:00Z' },
    )
    const nonFlowAssets: StudioAsset[] = [
      {
        id: 'char-1',
        kind: 'character',
        name: '主角',
        locked: true,
        descriptor: '风衣旅人',
        blobSha: 'sha-char',
        voiceId: null,
        meta: {},
        createdAt: '2026-12-10T13:00:00Z',
      },
      {
        id: 'ref-other',
        kind: 'reference',
        name: '普通参考图',
        locked: false,
        descriptor: null,
        blobSha: 'sha-ref',
        voiceId: null,
        meta: { source: 'upload' },
        createdAt: '2026-12-10T13:05:00Z',
      },
    ]

    const takes: StudioTake[] = [
      // Older version for a-img — newer version v2 should win
      makeTake('t-img-1', 'a-img', { version: 1, costCredits: '5', blobSha: 'sha-old' }),
      makeTake('t-img-2', 'a-img', { version: 2, costCredits: '15', blobSha: 'sha-img-v2' }),
      // Non-bible take with colliding ownerId must be ignored
      makeTake('t-wrong-kind', 'a-vid', {
        ownerKind: 'shot_video',
        version: 9,
        status: 'failed',
        blobSha: null,
      }),
      makeTake('t-vid-1', 'a-vid', {
        version: 1,
        provider: 'flow-video',
        model: 'veo-3',
        costCredits: '45',
        blobSha: 'sha-vid-1',
      }),
      makeTake('t-fail-1', 'a-fail', {
        version: 1,
        status: 'failed',
        errorCode: 'FLOW_QUOTA_HOURLY',
        costCredits: '0',
        blobSha: null,
      }),
    ]

    vi.spyOn(studioApi, 'blobTicket').mockImplementation(async (_auth, sha) => ({
      url: `https://blob.test/${sha}`,
      expiresInSeconds: 900,
    }))

    const props = makeFixture({
      assets: [imgAsset, ...nonFlowAssets, failAsset, vidAsset],
      takes,
      highlightId: 'a-vid',
    })

    const { container } = render(<StudioFlowLibrary {...props} />)

    const cards = Array.from(container.querySelectorAll<HTMLElement>('[data-flow-asset-id]'))
    expect(cards.map((c) => c.dataset.flowAssetId)).toEqual(['a-vid', 'a-fail', 'a-img'])
    expect(cards[0]).toHaveAttribute('data-highlight', 'true')
    expect(screen.queryByText('主角')).toBeNull()
    expect(screen.queryByText('普通参考图')).toBeNull()

    // Video card renders <video controls> + download + settled cost
    await waitFor(() => {
      const video = cards[0]!.querySelector('video')
      expect(video).not.toBeNull()
      expect(video).toHaveAttribute('src', 'https://blob.test/sha-vid-1')
      expect(video).toHaveAttribute('controls')
    })
    expect(within(cards[0]!).getByText('45 积分')).toBeVisible()
    expect(within(cards[0]!).getByRole('link', { name: '下载' })).toHaveAttribute(
      'href',
      'https://blob.test/sha-vid-1',
    )
    expect(within(cards[0]!).queryByRole('button', { name: '首帧转视频' })).toBeNull()

    // Failed card translates Flow error code without exposing raw code and shows 未扣费
    expect(within(cards[1]!).getByText(/本小时的生成次数已用完/)).toBeVisible()
    expect(within(cards[1]!).queryByText(/FLOW_QUOTA_HOURLY/)).toBeNull()
    expect(within(cards[1]!).getByText('未扣费')).toBeVisible()
    expect(within(cards[1]!).queryByRole('button', { name: '采用到镜头' })).toBeNull()

    // Image card renders <img> from latest bible take v2 + webp download + preview modal
    await waitFor(() => {
      const img = cards[2]!.querySelector('img')
      expect(img).not.toBeNull()
      expect(img).toHaveAttribute('src', 'https://blob.test/sha-img-v2')
    })
    expect(within(cards[2]!).getByText('15 积分')).toBeVisible()
    const dlLink = within(cards[2]!).getByRole('link', { name: '下载' })
    expect(dlLink).toHaveAttribute('download', expect.stringMatching(/\.webp$/))

    // Preview modal opens and closes
    fireEvent.click(within(cards[2]!).getByRole('button', { name: '预览' }))
    const dialog = screen.getByRole('dialog', { name: '文生图预览' })
    await waitFor(() =>
      expect(within(dialog).getByRole('img')).toHaveAttribute(
        'src',
        'https://blob.test/sha-img-v2',
      ),
    )
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭预览' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  test('remix passes full FlowDraft parameters and first-frame-to-video builds an i2v draft without image model', async () => {
    const imgAsset = makeFlowAsset(
      'a-img',
      {
        mode: 'i2i',
        prompt: '雾中灯塔暖光',
        aspect: '4:3',
        model: 'imagen-4',
        sources: [{ assetId: 'ref-0' }],
        targetShotId: 's2',
      },
      { createdAt: '2026-12-10T10:00:00Z' },
    )
    const vidAsset = makeFlowAsset(
      'a-vid',
      {
        mode: 'r2v',
        prompt: '低空掠过海面',
        aspect: '16:9',
        model: 'veo-3',
        durationSec: 8,
        sources: [{ takeId: 'tk-9' }],
        targetShotId: 'removed-shot',
      },
      { createdAt: '2026-12-10T11:00:00Z' },
    )
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: 'https://blob.test/ok',
      expiresInSeconds: 900,
    })

    const props = makeFixture({
      assets: [imgAsset, vidAsset],
      takes: [makeTake('t1', 'a-img'), makeTake('t2', 'a-vid')],
    })
    const { container } = render(<StudioFlowLibrary {...props} />)
    const [vidCard, imgCard] = Array.from(
      container.querySelectorAll<HTMLElement>('[data-flow-asset-id]'),
    )

    fireEvent.click(within(vidCard!).getByRole('button', { name: '复用参数' }))
    expect(props.onRemix).toHaveBeenNthCalledWith(1, {
      mode: 'r2v',
      prompt: '低空掠过海面',
      aspect: '16:9',
      model: 'veo-3',
      durationSec: 8,
      sources: [{ takeId: 'tk-9' }],
    })

    fireEvent.click(within(imgCard!).getByRole('button', { name: '复用参数' }))
    expect(props.onRemix).toHaveBeenNthCalledWith(2, {
      mode: 'i2i',
      prompt: '雾中灯塔暖光',
      aspect: '4:3',
      model: 'imagen-4',
      sources: [{ assetId: 'ref-0' }],
      targetShotId: 's2',
    })

    fireEvent.click(within(imgCard!).getByRole('button', { name: '首帧转视频' }))
    expect(props.onRemix).toHaveBeenNthCalledWith(3, {
      mode: 'i2v',
      prompt: '雾中灯塔暖光',
      aspect: '4:3',
      sources: [{ assetId: 'a-img' }],
      targetShotId: 's2',
    })
  })

  test('target shot prefers flow.targetShotId over single selected, requires explicit choice on multi/empty selection, and supports explicit override', async () => {
    const withTarget = makeFlowAsset(
      'a-target',
      { mode: 't2v', prompt: '有目标镜头', targetShotId: 's1' },
      { createdAt: '2026-12-10T12:00:00Z' },
    )
    const noTarget = makeFlowAsset(
      'a-free',
      { mode: 't2v', prompt: '无预设目标' },
      { createdAt: '2026-12-10T11:00:00Z' },
    )
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: 'https://blob.test/vid',
      expiresInSeconds: 900,
    })
    const applyFlow = vi.spyOn(studioApi, 'applyFlow').mockResolvedValue({ takeId: 'new-take' })

    // Case 1: single selection s2 -> a-target stays on s1, a-free defaults to s2
    const props = makeFixture({
      assets: [withTarget, noTarget],
      takes: [makeTake('t1', 'a-target'), makeTake('t2', 'a-free')],
      selected: ['s2'],
    })
    const { container, rerender } = render(<StudioFlowLibrary {...props} />)
    const [cardTarget, cardFree] = Array.from(
      container.querySelectorAll<HTMLElement>('[data-flow-asset-id]'),
    )
    expect(within(cardTarget!).getByLabelText('目标镜头')).toHaveValue('s1')
    expect(within(cardFree!).getByLabelText('目标镜头')).toHaveValue('s2')

    // Case 2: multi-select ['s2', 's3'] -> a-free clears to empty and disables adopt until explicitly chosen
    rerender(<StudioFlowLibrary {...props} selected={['s2', 's3']} />)
    expect(within(cardFree!).getByLabelText('目标镜头')).toHaveValue('')
    expect(within(cardFree!).getByRole('button', { name: '采用到镜头' })).toBeDisabled()

    // Explicit override on a-target from s1 -> s3
    fireEvent.change(within(cardTarget!).getByLabelText('目标镜头'), { target: { value: 's3' } })
    fireEvent.click(within(cardTarget!).getByRole('button', { name: '采用到镜头' }))
    expect(applyFlow).not.toHaveBeenCalled()
    expect(within(cardTarget!).getByText(/确认将此视频采用到 #3 灯塔远景/)).toBeVisible()
    expect(within(cardTarget!).getByText(/直接替代该镜头当前版本/)).toBeVisible()

    // Changing shot while confirmation is open dismisses stale confirmation
    fireEvent.change(within(cardTarget!).getByLabelText('目标镜头'), { target: { value: 's2' } })
    expect(within(cardTarget!).queryByRole('region', { name: '确认采用到镜头' })).toBeNull()

    fireEvent.click(within(cardTarget!).getByRole('button', { name: '采用到镜头' }))
    fireEvent.click(within(cardTarget!).getByRole('button', { name: '确认采用' }))
    await waitFor(() => expect(props.onApplied).toHaveBeenCalledWith('s2'))
    expect(applyFlow).toHaveBeenCalledWith(props.auth, 'proj-1', {
      assetId: 'a-target',
      shotId: 's2',
    })
    expect(props.onRefresh).toHaveBeenCalledOnce()
  })

  test('image adoption explains re-shoot with project settings and extra credits, supports cancel, then calls applyFlow + onRefresh + onApplied', async () => {
    const imgAsset = makeFlowAsset('a-img', { mode: 't2i', prompt: '首帧画面', targetShotId: 's1' })
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: 'https://blob.test/img',
      expiresInSeconds: 900,
    })
    const applyFlow = vi.spyOn(studioApi, 'applyFlow').mockResolvedValue({ takeId: 'tk-frame-1' })

    const props = makeFixture({
      assets: [imgAsset],
      takes: [makeTake('t1', 'a-img')],
    })
    render(<StudioFlowLibrary {...props} />)

    fireEvent.click(screen.getByRole('button', { name: '采用到镜头' }))
    expect(applyFlow).not.toHaveBeenCalled()
    const confirmRegion = screen.getByRole('region', { name: '确认采用到镜头' })
    expect(within(confirmRegion).getByText(/按项目设置重新拍摄视频/)).toBeVisible()
    expect(within(confirmRegion).getByText(/另需消耗积分/)).toBeVisible()

    // Cancel aborts without network call
    fireEvent.click(within(confirmRegion).getByRole('button', { name: '取消' }))
    expect(screen.queryByRole('region', { name: '确认采用到镜头' })).toBeNull()
    expect(applyFlow).not.toHaveBeenCalled()

    // Confirm triggers applyFlow -> onRefresh + onApplied
    fireEvent.click(screen.getByRole('button', { name: '采用到镜头' }))
    fireEvent.click(screen.getByRole('button', { name: '确认采用并重拍' }))
    await waitFor(() => expect(props.onApplied).toHaveBeenCalledWith('s1'))
    expect(props.onRefresh).toHaveBeenCalledOnce()
    expect(applyFlow).toHaveBeenCalledWith(props.auth, 'proj-1', {
      assetId: 'a-img',
      shotId: 's1',
    })
  })

  test.each(['draft', 'planning', 'composing', 'done', 'failed', 'canceled'] as const)(
    'forbids adopting when project status is %s',
    (status) => {
      const asset = makeFlowAsset('a1', { mode: 't2v', prompt: '测试视频', targetShotId: 's1' })
      vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
        url: 'https://blob.test/v',
        expiresInSeconds: 900,
      })
      const applyFlow = vi.spyOn(studioApi, 'applyFlow')
      const props = makeFixture({ status, assets: [asset], takes: [makeTake('t1', 'a1')] })

      render(<StudioFlowLibrary {...props} />)
      expect(screen.getByTestId('flow-apply-blocked')).toBeVisible()
      expect(screen.getByLabelText('目标镜头')).toBeDisabled()
      const btn = screen.getByRole('button', { name: '采用到镜头' })
      expect(btn).toBeDisabled()
      fireEvent.click(btn)
      expect(applyFlow).not.toHaveBeenCalled()
    },
  )

  test('prevents re-entrant apply calls and surfaces StudioApiError cleanly with retry recovery', async () => {
    const asset = makeFlowAsset('a1', { mode: 't2v', prompt: '防重入测试', targetShotId: 's1' })
    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: 'https://blob.test/v',
      expiresInSeconds: 900,
    })

    let rejectFirst!: (err: unknown) => void
    const applyFlow = vi
      .spyOn(studioApi, 'applyFlow')
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject
          }),
      )
      .mockResolvedValueOnce({ takeId: 'tk-retry-ok' })

    const props = makeFixture({ assets: [asset], takes: [makeTake('t1', 'a1')] })
    render(<StudioFlowLibrary {...props} />)

    fireEvent.click(screen.getByRole('button', { name: '采用到镜头' }))
    const confirmBtn = screen.getByRole('button', { name: '确认采用' })
    // Rapid double click before state update must only fire once
    fireEvent.click(confirmBtn)
    fireEvent.click(confirmBtn)
    expect(applyFlow).toHaveBeenCalledOnce()
    expect(screen.getByRole('button', { name: '正在采用…' })).toBeDisabled()

    await act(async () => {
      rejectFirst(new StudioApiError(409, 'STUDIO_BUDGET_EXCEEDED', 'budget exceeded'))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent(/项目预算不足/)
    expect(props.onRefresh).not.toHaveBeenCalled()
    expect(props.onApplied).not.toHaveBeenCalled()

    // Lock released after error -> retry succeeds
    fireEvent.click(screen.getByRole('button', { name: '确认采用' }))
    await waitFor(() => expect(props.onApplied).toHaveBeenCalledWith('s1'))
    expect(props.onRefresh).toHaveBeenCalledOnce()
    expect(applyFlow).toHaveBeenCalledTimes(2)
  })

  test.each(['epoch', 'session', 'project', 'composing', 'unmount'] as const)(
    'isolates in-flight applyFlow callbacks on %s change',
    async (change) => {
      const asset = makeFlowAsset('a1', { mode: 't2v', prompt: '身份隔离', targetShotId: 's1' })
      vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
        url: 'https://blob.test/v',
        expiresInSeconds: 900,
      })

      let resolveCall!: (val: { takeId: string }) => void
      const applyFlow = vi.spyOn(studioApi, 'applyFlow').mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveCall = resolve
          }),
      )

      const props = makeFixture({ assets: [asset], takes: [makeTake('t1', 'a1')] })
      const { rerender, unmount } = render(<StudioFlowLibrary {...props} />)

      fireEvent.click(screen.getByRole('button', { name: '采用到镜头' }))
      fireEvent.click(screen.getByRole('button', { name: '确认采用' }))
      await waitFor(() => expect(applyFlow).toHaveBeenCalledOnce())

      if (change === 'unmount') {
        unmount()
      } else if (change === 'epoch') {
        act(() => {
          props.auth.beginIdentity()
        })
      } else if (change === 'session') {
        rerender(
          <StudioFlowLibrary {...props} auth={createMemoryAuthSession(vi.fn(), 'token-2')} />,
        )
      } else if (change === 'project') {
        rerender(
          <StudioFlowLibrary
            {...props}
            view={{ ...props.view, project: { ...props.view.project, id: 'proj-2' } }}
          />,
        )
      } else {
        rerender(
          <StudioFlowLibrary
            {...props}
            view={{ ...props.view, project: { ...props.view.project, status: 'composing' } }}
          />,
        )
      }

      await act(async () => {
        resolveCall({ takeId: 'stale-take' })
      })

      expect(props.onRefresh).not.toHaveBeenCalled()
      expect(props.onApplied).not.toHaveBeenCalled()
      if (
        change === 'epoch' ||
        change === 'session' ||
        change === 'project' ||
        change === 'composing'
      ) {
        expect(screen.queryByRole('region', { name: '确认采用到镜头' })).toBeNull()
      }
    },
  )

  test('renders empty state when project has no Flow assets and supports kind filtering', () => {
    const props = makeFixture({ assets: [], takes: [] })
    const { rerender } = render(<StudioFlowLibrary {...props} />)
    expect(screen.getByText('还没有 Google Flow 生成记录')).toBeVisible()

    vi.spyOn(studioApi, 'blobTicket').mockResolvedValue({
      url: 'https://blob.test/m',
      expiresInSeconds: 900,
    })
    const img = makeFlowAsset('a-img', { mode: 't2i', prompt: '静态图' })
    rerender(
      <StudioFlowLibrary
        {...props}
        view={{
          ...props.view,
          assets: [img],
          takes: [makeTake('t1', 'a-img')],
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '视频 0' }))
    expect(screen.getByText('当前筛选下暂无记录')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '查看全部记录' }))
    expect(screen.getByText('静态图')).toBeVisible()
  })
})
