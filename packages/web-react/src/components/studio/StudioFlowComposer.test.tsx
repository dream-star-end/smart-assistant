import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createMemoryAuthSession } from '../../lib/authSession'
import { StudioApiError, studioApi } from '../../lib/studio/api'
import type { FlowDraft, FlowGenerate, FlowMode } from '../../lib/studio/flow'
import type { ProvidersView, StudioProject, StudioProjectView } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { StudioFlowComposer, type StudioFlowComposerProps } from './StudioFlowComposer'

interface MockSourcesProps {
  auth: AuthSession
  view: StudioProjectView
  sources: FlowDraft['sources']
  onChange: (next: FlowDraft['sources']) => void
  mode: FlowMode
  max: number
  onRefresh: () => void
  onBusyChange: (busy: boolean) => void
}

let latestSourcesProps: MockSourcesProps | null = null

vi.mock('./StudioFlowSources', () => ({
  StudioFlowSources: (props: MockSourcesProps) => {
    latestSourcesProps = props
    return (
      <div
        data-testid="mock-flow-sources"
        data-mode={props.mode}
        data-max={String(props.max)}
        data-count={String(props.sources.length)}
      >
        <button
          type="button"
          onClick={() =>
            props.onChange([...props.sources, { assetId: `a${props.sources.length + 1}` }])
          }
        >
          mock-add-asset
        </button>
        <button
          type="button"
          onClick={() =>
            props.onChange([
              { assetId: 'a1' },
              { assetId: 'a2' },
              { assetId: 'a3' },
              { assetId: 'a4' },
              { takeId: 't5' },
            ])
          }
        >
          mock-set-5
        </button>
        <button type="button" onClick={() => props.onBusyChange(true)}>
          mock-busy-on
        </button>
        <button type="button" onClick={() => props.onBusyChange(false)}>
          mock-busy-off
        </button>
        <button type="button" onClick={() => props.onRefresh()}>
          mock-refresh
        </button>
      </div>
    )
  },
}))

type GenerateFlowMock = ReturnType<
  typeof vi.fn<
    (auth: AuthSession, projectId: string, body: FlowGenerate) => Promise<{ assetId: string }>
  >
>

const origGenerateFlowDesc = Object.getOwnPropertyDescriptor(studioApi, 'generateFlow')
const origOnLineDesc = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine')

function stubGenerateFlow(
  impl?: (auth: AuthSession, projectId: string, body: FlowGenerate) => Promise<{ assetId: string }>,
): GenerateFlowMock {
  const fn = vi.fn(impl ?? (async () => ({ assetId: 'asset-1' })))
  Object.defineProperty(studioApi, 'generateFlow', {
    value: fn,
    writable: true,
    configurable: true,
    enumerable: true,
  })
  return fn
}

function setBrowserOnline(value: boolean) {
  Object.defineProperty(Navigator.prototype, 'onLine', {
    configurable: true,
    get: () => value,
  })
  act(() => {
    window.dispatchEvent(new Event(value ? 'online' : 'offline'))
  })
}

afterEach(() => {
  cleanup()
  latestSourcesProps = null
  if (origGenerateFlowDesc) {
    Object.defineProperty(studioApi, 'generateFlow', origGenerateFlowDesc)
  } else {
    Reflect.deleteProperty(studioApi, 'generateFlow')
  }
  if (origOnLineDesc) {
    Object.defineProperty(Navigator.prototype, 'onLine', origOnLineDesc)
  }
})

function makeProviders(overrides?: {
  imageState?: 'ready' | 'offline' | 'disabled' | 'unconfigured'
  videoState?: 'ready' | 'offline' | 'disabled' | 'unconfigured'
  onlyImagen4?: boolean
}): ProvidersView {
  const imageModels = overrides?.onlyImagen4
    ? [
        {
          id: 'imagen4',
          label: 'Imagen 4 (Flow)',
          ops: ['image.generate'],
          isDefault: true,
          pricing: { mode: 'fixed' as const, credits: 10 },
        },
      ]
    : [
        {
          id: 'nano3',
          label: 'Nano Banana 3 (Flow)',
          ops: ['image.generate', 'image.edit'],
          isDefault: true,
          pricing: { mode: 'fixed' as const, credits: 10 },
        },
        {
          id: 'imagen4',
          label: 'Imagen 4 (Flow)',
          ops: ['image.generate'],
          pricing: { mode: 'fixed' as const, credits: 10 },
        },
      ]

  return {
    kinds: [
      {
        kind: 'image',
        state:
          overrides?.imageState === 'offline'
            ? 'offline'
            : overrides?.imageState === 'disabled' || overrides?.imageState === 'unconfigured'
              ? 'unconfigured'
              : 'ready',
        providers: [
          {
            id: 'flow-image',
            label: 'Google Flow',
            state: overrides?.imageState ?? 'ready',
            models: imageModels,
          },
        ],
      },
      {
        kind: 'video',
        state:
          overrides?.videoState === 'offline'
            ? 'offline'
            : overrides?.videoState === 'disabled' || overrides?.videoState === 'unconfigured'
              ? 'unconfigured'
              : 'ready',
        providers: [
          {
            id: 'flow-video',
            label: 'Google Flow',
            state: overrides?.videoState ?? 'ready',
            models: [
              {
                id: 'omni-1.2-flash',
                label: 'Gemini Omni 1.2 Flash (Flow)',
                ops: ['video.from_image', 'video.from_text'],
                isDefault: true,
                pricing: { mode: 'per_second', creditsPerSec: 30, minSec: 3, maxSec: 15 },
              },
              {
                id: 'veo-lite',
                label: 'Veo 3.1 Lite (Flow)',
                ops: ['video.from_image', 'video.from_text'],
                pricing: {
                  mode: 'quote',
                  maxCredits: 100,
                  note: '4–8 秒，按实际报价结算',
                },
              },
            ],
          },
        ],
      },
    ],
  }
}

function makeFixture(
  overrides?: Partial<StudioFlowComposerProps> & {
    projectPatch?: Partial<StudioProject>
  },
): StudioFlowComposerProps {
  const view: StudioProjectView = overrides?.view ?? {
    project: {
      id: 'proj-1',
      title: '霓虹海岸',
      brief: '一段雨夜霓虹公路片',
      status: 'running',
      autonomy: 'confirm',
      aspect: '16:9',
      fps: 24,
      targetSec: 30,
      budgetCredits: '500',
      spentCredits: '100',
      reservedCredits: '50',
      settings: {},
      rev: 1,
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:00:00Z',
      ...overrides?.projectPatch,
    },
    shots: [
      { id: 's1', ordinal: 0, spec: { title: '开场远景' }, status: 'planned', activeTakeId: null },
      { id: 's2', ordinal: 1, spec: { title: '雨夜车窗' }, status: 'ready', activeTakeId: null },
      { id: 's3', ordinal: 2, spec: { title: '海面日出' }, status: 'planned', activeTakeId: null },
    ],
    lines: [],
    assets: [],
    takes: [],
    events: [],
  }
  return {
    auth: overrides?.auth ?? createMemoryAuthSession(vi.fn(), 'test'),
    view,
    providers: overrides?.providers ?? makeProviders(),
    selected: overrides?.selected ?? [],
    seed: overrides?.seed ?? null,
    onSubmitted: overrides?.onSubmitted ?? vi.fn(),
    onRefresh: overrides?.onRefresh ?? vi.fn(),
  }
}

const promptBox = () => screen.getByRole('textbox', { name: 'Flow 提示词' })
const modeBtn = (name: string) =>
  within(screen.getByRole('group', { name: '生成模式' })).getByRole('button', { name })
const aspectGroup = () => screen.getByRole('group', { name: '画幅比例' })
const submitBtn = () =>
  screen.getByRole('button', { name: /生成图片|生成视频|重试生成|正在提交|等待素材处理/ })

describe('StudioFlowComposer', () => {
  test('honors project models across kinds and requires an explicit switch for unsupported edits', () => {
    const props = makeFixture({ projectPatch: { settings: {
      imageProvider: 'flow-image', imageModel: 'imagen4',
      videoProvider: 'flow-video', videoModel: 'veo-lite',
    } } })
    render(<StudioFlowComposer {...props} />)
    expect(screen.getByRole('button', { name: /Imagen 4/ })).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(modeBtn('图生图'))
    expect(screen.getByText(/原模型已不可用或不支持此模式/)).toBeInTheDocument()
    expect(submitBtn()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: /Nano Banana 3/ }))
    expect(screen.queryByText(/原模型已不可用或不支持此模式/)).toBeNull()
    fireEvent.click(modeBtn('文生视频'))
    expect(screen.getByRole('button', { name: /Veo 3.1 Lite/ })).toHaveAttribute('aria-pressed', 'true')
  })

  test('renders ready models & prices, enforces 5 image / 2 video aspects, and follows the provider’s advertised operations', async () => {
    const gen = stubGenerateFlow()
    const props = makeFixture({ projectPatch: { aspect: '1:1' } })
    render(<StudioFlowComposer {...props} />)

    // Image mode shows 5 aspects and both models with prices
    expect(within(aspectGroup()).getAllByRole('button')).toHaveLength(5)
    expect(screen.getByRole('button', { name: /Nano Banana 3.*10 积分\/张/ })).toBeEnabled()
    const imagenBtn = screen.getByRole('button', { name: /Imagen 4.*10 积分\/张/ })
    expect(imagenBtn).toBeEnabled()

    // A generate-only catalog entry cannot be used for edits, even if other accounts allow it.
    fireEvent.click(imagenBtn)
    expect(imagenBtn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(modeBtn('图生图'))
    expect(screen.getByRole('button', { name: /Imagen 4/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Nano Banana 3/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    )

    // Switch to video -> only 16:9 and 9:16 aspects; previous 1:1 coerced to 16:9
    fireEvent.click(modeBtn('文生视频'))
    const videoAspects = within(aspectGroup()).getAllByRole('button')
    expect(videoAspects).toHaveLength(2)
    expect(videoAspects[0]).toHaveAttribute('aria-pressed', 'true')
    expect(
      screen.getByRole('button', { name: /Gemini Omni 1\.2 Flash.*30 积分\/秒/ }),
    ).toBeVisible()
    expect(screen.getByRole('button', { name: /Veo 3\.1 Lite.*约 ≤100 积分\/条/ })).toBeVisible()

    // Submit t2v -> sends 16:9, Omni default 5s, maxCredits 150, sources []
    fireEvent.change(promptBox(), { target: { value: '  海风拂过海岸公路  ' } })
    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledOnce())
    const [, projectId, body] = gen.mock.calls[0]
    expect(projectId).toBe('proj-1')
    expect(body).toMatchObject({
      mode: 't2v',
      prompt: '海风拂过海岸公路',
      aspect: '16:9',
      model: 'omni-1.2-flash',
      durationSec: 5,
      sources: [],
      maxCredits: 150,
    })
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/i)
    expect(props.onSubmitted).toHaveBeenCalledWith('asset-1')
  })

  test('uses the advertised marginal rate only for seconds after the breakpoint, including the submit cap', async () => {
    const gen = stubGenerateFlow()
    const providers = makeProviders()
    const omni = providers.kinds.find((kind) => kind.kind === 'video')!.providers[0].models[0]
    omni.pricing = {
      mode: 'per_second', creditsPerSec: 30, minSec: 3, maxSec: 15,
      additionalRate: { afterSec: 10, creditsPerSec: 60 },
    }
    render(<StudioFlowComposer {...makeFixture({ providers })} />)
    fireEvent.click(modeBtn('文生视频'))
    fireEvent.change(promptBox(), { target: { value: '花粉的宇宙' } })
    expect(screen.getByText('前 10 秒 30 积分/秒，之后 60 积分/秒')).toBeVisible()
    const slider = screen.getByRole('slider', { name: '视频时长（秒）' })
    for (const [value, formula, total] of [
      ['5', '5 秒 × 30', 150],
      ['10', '10 秒 × 30', 300],
      ['11', '10 秒 × 30 + 1 秒 × 60', 360],
      ['15', '10 秒 × 30 + 5 秒 × 60', 600],
    ] as const) {
      fireEvent.change(slider, { target: { value } })
      expect(screen.getByText(`${formula} = ${total} 积分`)).toBeVisible()
      expect(screen.getByText(`${total} 积分`)).toBeVisible()
    }
    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledOnce())
    expect(gen.mock.calls[0][2]).toMatchObject({ durationSec: 15, maxCredits: 600 })
  })

  test('enforces Omni 3-15s per-second, Veo Lite 4-8s quote ceiling, and allows submission even when estimate exceeds legacy budgetCredits', async () => {
    const gen = stubGenerateFlow()
    const props = makeFixture({
      projectPatch: { budgetCredits: '100', spentCredits: '80', reservedCredits: '20' },
    })
    render(<StudioFlowComposer {...props} />)

    fireEvent.click(modeBtn('文生视频'))
    fireEvent.change(promptBox(), { target: { value: '慢镜头雨滴落下' } })

    const slider = screen.getByRole('slider', { name: '视频时长（秒）' })
    expect(slider).toHaveAttribute('min', '3')
    expect(slider).toHaveAttribute('max', '15')
    expect(slider).toHaveValue('5')
    expect(submitBtn()).toBeEnabled()

    for (const value of ['3', '15']) {
      fireEvent.change(slider, { target: { value } })
      expect(screen.getAllByText(value + ' 秒')).toHaveLength(1)
    }
    expect(screen.getByText('15 秒 × 30 = 450 积分')).toBeVisible()

    // Raise Omni to 8s -> 240 > legacy budgetCredits (100) -> remains enabled without budget alert
    fireEvent.change(slider, { target: { value: '8' } })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText(/可用预算|超出项目可用预算|无法校验项目预算/)).toBeNull()
    expect(screen.getByText('本次预估')).toBeVisible()
    expect(screen.getByText('240 积分')).toBeVisible()
    expect(screen.getByText('项目已用')).toBeVisible()
    expect(screen.getByText('80 积分')).toBeVisible()
    expect(submitBtn()).toBeEnabled()

    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledOnce())
    expect(gen.mock.calls[0][2]).toMatchObject({
      mode: 't2v',
      model: 'omni-1.2-flash',
      durationSec: 8,
      maxCredits: 240,
    })

    // Switch to Veo Lite -> range 4-8s, clamped/default, quote ceiling 100 -> allowed
    fireEvent.click(screen.getByRole('button', { name: /Veo 3\.1 Lite/ }))
    expect(slider).toHaveAttribute('min', '4')
    expect(slider).toHaveAttribute('max', '8')
    expect(submitBtn()).toBeEnabled()

    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledTimes(2))
    expect(gen.mock.calls[1][2]).toMatchObject({
      mode: 't2v',
      model: 'veo-lite',
      durationSec: 8,
      maxCredits: 100,
    })

    // Fresh composer starting on Veo Lite defaults duration to 6s
    cleanup()
    const props2 = makeFixture()
    render(<StudioFlowComposer {...props2} />)
    fireEvent.click(modeBtn('文生视频'))
    fireEvent.click(screen.getByRole('button', { name: /Veo 3\.1 Lite/ }))
    expect(screen.getByRole('slider', { name: '视频时长（秒）' })).toHaveValue('6')

    // Unpriced model does not warn about missing budget validation or block submit
    cleanup()
    const unpricedProviders = makeProviders()
    unpricedProviders.kinds[0]!.providers[0]!.models = [
      { id: 'nano3', label: 'Nano Banana 3 (Flow)', ops: ['image.generate'], isDefault: true },
    ]
    render(<StudioFlowComposer {...makeFixture({ providers: unpricedProviders })} />)
    expect(screen.queryByText(/无法校验项目预算/)).toBeNull()
    fireEvent.change(promptBox(), { target: { value: '无单价模型直出测试' } })
    expect(submitBtn()).toBeEnabled()
  })

  test('validates prompt 1-4000 chars and guards IME Ctrl+Enter', () => {
    const gen = stubGenerateFlow()
    render(<StudioFlowComposer {...makeFixture()} />)

    // Empty / whitespace blocked
    expect(submitBtn()).toBeDisabled()
    fireEvent.change(promptBox(), { target: { value: '   \n\t  ' } })
    expect(submitBtn()).toBeDisabled()

    // 4001 chars blocked
    fireEvent.change(promptBox(), { target: { value: 'a'.repeat(4001) } })
    expect(submitBtn()).toBeDisabled()
    expect(screen.getByText(/4001 \/ 4000/)).toBeVisible()

    // 4000 chars allowed; IME Ctrl+Enter must not submit
    fireEvent.change(promptBox(), { target: { value: 'a'.repeat(4000) } })
    expect(submitBtn()).toBeEnabled()
    fireEvent.keyDown(promptBox(), { key: 'Enter', ctrlKey: true, isComposing: true })
    expect(gen).not.toHaveBeenCalled()
  })

  test('delegates source management to StudioFlowSources with mode/max/busy guards (i2i 7, i2v 2, r2v 7 / Veo 3)', async () => {
    const gen = stubGenerateFlow()
    const props = makeFixture()
    render(<StudioFlowComposer {...props} />)
    fireEvent.change(promptBox(), { target: { value: '延续角色造型' } })

    // t2i has no StudioFlowSources
    expect(screen.queryByTestId('mock-flow-sources')).toBeNull()

    // i2i -> max 7, requires >= 1
    fireEvent.click(modeBtn('图生图'))
    expect(screen.getByTestId('mock-flow-sources')).toHaveAttribute('data-max', '7')
    expect(submitBtn()).toBeDisabled()

    // i2v -> max 2
    fireEvent.click(modeBtn('首尾帧视频'))
    expect(screen.getByTestId('mock-flow-sources')).toHaveAttribute('data-max', '2')

    // r2v with Omni -> max 7; add 5 sources
    fireEvent.click(modeBtn('参考生视频'))
    expect(screen.getByTestId('mock-flow-sources')).toHaveAttribute('data-max', '7')
    fireEvent.click(screen.getByRole('button', { name: 'mock-set-5' }))
    expect(latestSourcesProps?.sources).toHaveLength(5)
    expect(submitBtn()).toBeEnabled()

    // Busy from StudioFlowSources blocks submission
    fireEvent.click(screen.getByRole('button', { name: 'mock-busy-on' }))
    expect(submitBtn()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'mock-busy-off' }))
    expect(submitBtn()).toBeEnabled()

    // Refresh callback forwards cleanly
    fireEvent.click(screen.getByRole('button', { name: 'mock-refresh' }))
    expect(props.onRefresh).toHaveBeenCalledOnce()

    // Switch to Veo Lite -> max drops to 3 -> 5 sources blocked until trimmed
    fireEvent.click(screen.getByRole('button', { name: /Veo 3\.1 Lite/ }))
    expect(screen.getByTestId('mock-flow-sources')).toHaveAttribute('data-max', '3')
    expect(submitBtn()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '保留前 3 张' }))
    expect(submitBtn()).toBeEnabled()

    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledOnce())
    expect(gen.mock.calls[0][2].sources).toEqual([
      { assetId: 'a1' },
      { assetId: 'a2' },
      { assetId: 'a3' },
    ])
  })

  test('allows binding at most one selected shot or none, notes non-adoption, and blocks removed bound shot', async () => {
    const gen = stubGenerateFlow()
    const props = makeFixture({ selected: ['s2'] })
    const { rerender } = render(<StudioFlowComposer {...props} />)

    expect(screen.getByText(/不会直接采用/)).toBeVisible()
    fireEvent.change(promptBox(), { target: { value: '雨夜特写' } })
    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledOnce())
    expect(gen.mock.calls[0][2].targetShotId).toBe('s2')

    // Unbind -> omits targetShotId
    fireEvent.click(screen.getByRole('button', { name: '不绑定镜头' }))
    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledTimes(2))
    expect('targetShotId' in gen.mock.calls[1][2]).toBe(false)

    // Multi-selected shots -> defaults to unbound, user can pick one
    rerender(<StudioFlowComposer {...props} selected={['s1', 's3']} />)
    expect(screen.getByRole('button', { name: '不绑定镜头' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    fireEvent.click(screen.getByRole('button', { name: '镜头 03' }))
    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledTimes(3))
    expect(gen.mock.calls[2][2].targetShotId).toBe('s3')

    // If bound shot disappears from view.shots, submit is blocked until cleared
    rerender(
      <StudioFlowComposer
        {...props}
        selected={['s1', 's3']}
        view={{ ...props.view, shots: props.view.shots.filter((s) => s.id !== 's3') }}
      />,
    )
    expect(submitBtn()).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: '取消绑定' }))
    expect(submitBtn()).toBeEnabled()
  })

  test('reuses requestId on same-params network failure, mints new uuid on explicit new generation or param change or 4xx', async () => {
    const calls: FlowGenerate[] = []
    let mode: 'neterr' | '4xx' | 'ok' = 'neterr'
    stubGenerateFlow(async (_auth, _pid, body) => {
      calls.push(structuredClone(body))
      if (mode === 'neterr') throw new TypeError('Failed to fetch')
      if (mode === '4xx') throw new StudioApiError(409, 'FLOW_BUSY', 'busy')
      return { assetId: `asset-${calls.length}` }
    })
    const props = makeFixture()
    render(<StudioFlowComposer {...props} />)
    fireEvent.change(promptBox(), { target: { value: '山谷晨雾' } })

    // 1st attempt fails with network error
    fireEvent.click(submitBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent('网络异常')
    const id1 = calls[0].requestId

    // 2nd attempt (Retry with identical params) MUST reuse requestId
    fireEvent.click(screen.getByRole('button', { name: '重试生成' }))
    // The mock records requests before React commits the result. Wait for the
    // retry UI, not just the call count, before starting the next generation.
    const generateNew = await screen.findByRole('button', { name: '作为新生成提交' })
    expect(generateNew).toBeEnabled()
    expect(calls).toHaveLength(2)
    expect(calls[1].requestId).toBe(id1)

    // 3rd attempt: user clicks explicit "作为新生成提交" -> MUST mint a new UUID
    mode = 'ok'
    fireEvent.click(generateNew)
    expect(await screen.findByRole('button', { name: '生成图片' })).toBeEnabled()
    expect(calls).toHaveLength(3)
    const id3 = calls[2].requestId
    expect(id3).not.toBe(id1)
    expect(props.onSubmitted).toHaveBeenCalledWith('asset-3')

    // 4th attempt after success with identical params -> explicit new generation -> new UUID
    fireEvent.click(submitBtn())
    expect(await screen.findByRole('button', { name: '生成图片' })).toBeEnabled()
    expect(props.onSubmitted).toHaveBeenCalledWith('asset-4')
    expect(calls).toHaveLength(4)
    expect(calls[3].requestId).not.toBe(id3)

    // 5th attempt fails with network error, then user edits prompt -> 6th mints new UUID
    mode = 'neterr'
    fireEvent.click(submitBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent('网络异常')
    expect(calls).toHaveLength(5)
    const id5 = calls[4].requestId
    fireEvent.change(promptBox(), { target: { value: '山谷晨雾加阳光' } })
    mode = '4xx'
    fireEvent.click(submitBtn())
    expect(await screen.findByRole('alert')).toHaveTextContent('Google Flow 正忙')
    expect(calls).toHaveLength(6)
    expect(calls[5].requestId).not.toBe(id5)

    // After 4xx business error, next submit mints new UUID (no stale requestId reuse)
    mode = 'ok'
    fireEvent.click(submitBtn())
    await waitFor(() => expect(props.onSubmitted).toHaveBeenCalledWith('asset-7'))
    expect(calls).toHaveLength(7)
    expect(calls[6].requestId).not.toBe(calls[5].requestId)
  })

  test.each([
    ['provider offline', { providers: makeProviders({ imageState: 'offline' }) }],
    ['done', { projectPatch: { status: 'done' as const } }],
    ['failed', { projectPatch: { status: 'failed' as const } }],
    ['canceled', { projectPatch: { status: 'canceled' as const } }],
    ['paused', { projectPatch: { status: 'paused' as const } }],
    ['composing', { projectPatch: { status: 'composing' as const } }],
    [
      'provider_failure',
      {
        projectPatch: {
          status: 'awaiting_user' as const,
          settings: { awaitingReason: 'provider_failure' },
        },
      },
    ],
  ])('blocks submission when %s', (_label, patch) => {
    const gen = stubGenerateFlow()
    render(
      <StudioFlowComposer
        {...makeFixture({
          ...patch,
          seed: { seq: 1, draft: { prompt: '日落海湾' } },
        })}
      />,
    )
    expect(promptBox()).toHaveValue('日落海湾')
    expect(submitBtn()).toBeDisabled()
    fireEvent.click(submitBtn())
    fireEvent.keyDown(promptBox(), { key: 'Enter', ctrlKey: true })
    expect(gen).not.toHaveBeenCalled()
  })

  test('distinguishes project alternatives from Flow and does not invent durations while offline', () => {
    const providers = makeProviders({ imageState: 'offline', videoState: 'offline' })
    const image = providers.kinds.find((k) => k.kind === 'image')!
    image.state = 'ready'
    image.providers.push({
      id: 'edit-only', state: 'ready', label: 'Edit only',
      models: [{ id: 'edit', label: 'Editor', ops: ['image.edit'] }],
    })
    const props = makeFixture({
      providers, projectPatch: { status: 'draft' },
      seed: { seq: 1, draft: { mode: 't2i', prompt: '彩虹' } },
    })
    render(<StudioFlowComposer {...props} contextual />)
    expect(screen.getByRole('status')).toHaveTextContent('Flow 当前离线')
    expect(screen.getByRole('status')).not.toHaveTextContent('Edit only')
    expect(screen.queryByText(/Ctrl .* Enter 发起生成/)).toBeNull()
    fireEvent.click(screen.getByText(/^生成方式 · 文生图/))
    fireEvent.click(modeBtn('文生视频'))
    expect(screen.queryByRole('slider', { name: '视频时长（秒）' })).toBeNull()
    expect(screen.getByRole('status')).toHaveTextContent('视频')
    expect(submitBtn()).toBeDisabled()
  })

  test('blocks submission when browser is offline and resumes when online; awaiting_user approve_plan can submit', async () => {
    const gen = stubGenerateFlow()
    render(
      <StudioFlowComposer
        {...makeFixture({
          projectPatch: {
            status: 'awaiting_user',
            settings: { awaitingReason: 'approve_plan' },
          },
        })}
      />,
    )
    fireEvent.change(promptBox(), { target: { value: '夜景灯火' } })
    expect(submitBtn()).toBeEnabled()

    setBrowserOnline(false)
    expect(submitBtn()).toBeDisabled()
    expect(screen.getByRole('status')).toHaveTextContent('离线')

    setBrowserOnline(true)
    expect(submitBtn()).toBeEnabled()
    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledOnce())
  })

  test('prevents re-entry while busy and isolates callbacks/state on epoch, session, project, terminal, and unmount changes', async () => {
    const cases = ['epoch', 'session', 'project', 'terminal', 'unmount'] as const
    for (const change of cases) {
      let resolveReq!: (v: { assetId: string }) => void
      const gen = stubGenerateFlow(
        () =>
          new Promise<{ assetId: string }>((resolve) => {
            resolveReq = resolve
          }),
      )
      const props = makeFixture()
      const { rerender, unmount } = render(<StudioFlowComposer {...props} />)
      fireEvent.change(promptBox(), { target: { value: '雪山航拍' } })

      // Rapid double click -> single flight only
      fireEvent.click(submitBtn())
      fireEvent.click(submitBtn())
      expect(gen).toHaveBeenCalledOnce()

      if (change === 'unmount') {
        unmount()
      } else if (change === 'epoch') {
        act(() => {
          props.auth.beginIdentity()
        })
      } else if (change === 'session') {
        rerender(<StudioFlowComposer {...props} auth={createMemoryAuthSession(vi.fn(), 'other')} />)
      } else if (change === 'project') {
        rerender(
          <StudioFlowComposer
            {...props}
            view={{ ...props.view, project: { ...props.view.project, id: 'proj-2' } }}
          />,
        )
      } else if (change === 'terminal') {
        rerender(
          <StudioFlowComposer
            {...props}
            view={{ ...props.view, project: { ...props.view.project, status: 'done' } }}
          />,
        )
      }

      await act(async () => {
        resolveReq({ assetId: 'late-asset' })
      })
      expect(props.onSubmitted).not.toHaveBeenCalled()
      expect(props.onRefresh).not.toHaveBeenCalled()

      if (change === 'epoch' || change === 'session' || change === 'project') {
        expect(promptBox()).toHaveValue('')
      }
      cleanup()
    }
  })

  test('applies seed for regeneration/director drafts once per seq without clobbering edits', async () => {
    const gen = stubGenerateFlow()
    const props = makeFixture({
      seed: {
        seq: 1,
        draft: {
          mode: 'i2v',
          model: 'veo-lite',
          aspect: '9:16',
          durationSec: 7,
          prompt: '从静止海岸缓缓推进',
          sources: [{ assetId: 'a-first' }, { takeId: 't-last' }],
          targetShotId: 's2',
        },
      },
    })
    const { rerender } = render(<StudioFlowComposer {...props} />)

    expect(modeBtn('首尾帧视频')).toHaveAttribute('aria-pressed', 'true')
    expect(promptBox()).toHaveValue('从静止海岸缓缓推进')
    expect(screen.getByRole('slider', { name: '视频时长（秒）' })).toHaveValue('8')
    expect(screen.getByRole('slider', { name: '视频时长（秒）' })).toHaveAttribute('step', '2')
    expect(screen.getByTestId('mock-flow-sources')).toHaveAttribute('data-count', '2')
    expect(screen.getByRole('button', { name: '镜头 02' })).toHaveAttribute('aria-pressed', 'true')

    // User edits prompt; re-render with SAME seq=1 must NOT overwrite user edit
    fireEvent.change(promptBox(), { target: { value: '用户手动微调后的提示词' } })
    rerender(<StudioFlowComposer {...props} seed={{ seq: 1, draft: props.seed!.draft }} />)
    expect(promptBox()).toHaveValue('用户手动微调后的提示词')

    // New seq=2 applies director draft prefill and submits cleanly
    rerender(
      <StudioFlowComposer
        {...props}
        seed={{
          seq: 2,
          draft: {
            mode: 't2i',
            model: 'nano3',
            aspect: '4:3',
            prompt: '导演草稿：金色黄昏海堤',
            sources: [],
            targetShotId: undefined,
          },
        }}
      />,
    )
    expect(modeBtn('文生图')).toHaveAttribute('aria-pressed', 'true')
    expect(promptBox()).toHaveValue('导演草稿：金色黄昏海堤')
    fireEvent.click(submitBtn())
    await waitFor(() => expect(gen).toHaveBeenCalledOnce())
    expect(gen.mock.calls[0][2]).toMatchObject({
      mode: 't2i',
      model: 'nano3',
      aspect: '4:3',
      prompt: '导演草稿：金色黄昏海堤',
      sources: [],
      maxCredits: 10,
    })
    expect('targetShotId' in gen.mock.calls[0][2]).toBe(false)
    expect('durationSec' in gen.mock.calls[0][2]).toBe(false)
  })
})
