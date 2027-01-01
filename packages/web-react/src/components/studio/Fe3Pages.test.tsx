import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../lib/studio/api', () => ({
  studioApi: {
    blobTicket: vi.fn(async (_a: unknown, sha: string) => ({
      url: `/blob/${sha}`,
      expiresInSeconds: 900,
    })),
  },
}))

import type { ProvidersView, StudioProjectView, StudioTake } from '../../lib/studio/types'
import { FinalPage, costBreakdown } from './pages/Final'
import { VoicePage } from './pages/Voice'

afterEach(cleanup)

const auth = { snapshot: () => ({ token: 't', epoch: 1 }) } as never
const prov = (voice: 'ready' | 'unconfigured', music: 'ready' | 'unconfigured'): ProvidersView => ({
  kinds: [
    {
      kind: 'voice',
      state: voice,
      providers:
        voice === 'ready'
          ? [
              {
                id: 'minimax-speech',
                label: 'MiniMax 语音',
                state: 'ready',
                // Design / clone listed = the server switch is on (user 2026-10-24 05:02).
                models: [
                  { id: 'voice-design', label: '声音设计', ops: ['voice.design'] },
                  { id: 'voice-clone', label: '快速复刻', ops: ['voice.clone'] },
                ],
              },
            ]
          : [],
    },
    { kind: 'music', state: music, providers: [] },
  ],
})
const take = (over: Partial<StudioTake>): StudioTake => ({
  id: 't',
  ownerKind: 'line',
  ownerId: 'l0',
  version: 1,
  provider: 'minimax-speech',
  model: 'speech-2.8-turbo',
  op: 'voice.tts',
  status: 'succeeded',
  errorCode: null,
  costCredits: '1',
  qa: null,
  blobSha: 'a'.repeat(64),
  createdAt: '',
  finishedAt: null,
  ...over,
})
function view(over: Partial<StudioProjectView> = {}): StudioProjectView {
  return {
    project: {
      id: 'p',
      title: '冬日来客',
      status: 'running',
      autonomy: 'max',
      aspect: '16:9',
      fps: 24,
      budgetCredits: '2000',
      spentCredits: '742',
      reservedCredits: '0',
    } as never,
    shots: [
      { id: 's0', ordinal: 0, spec: { durationSec: 5 }, status: 'ready', activeTakeId: null },
    ],
    lines: [
      {
        id: 'l0',
        shotId: 's0',
        ordinal: 0,
        speakerAssetId: null,
        text: '清晨，北方的雪松林慢慢醒来。',
        emotion: '沉稳',
        speed: 0.95,
        status: 'ready',
        activeTakeId: null,
      },
      {
        id: 'l1',
        shotId: 's0',
        ordinal: 1,
        speakerAssetId: null,
        text: '它听见了什么？',
        emotion: null,
        speed: null,
        status: 'planned',
        activeTakeId: null,
      },
    ],
    assets: [
      {
        id: 'v1',
        kind: 'voice',
        name: '旁白 · 沉稳男声',
        locked: true,
        descriptor: '系统音色',
        blobSha: null,
        voiceId: 'male-qn-jingying',
        meta: {},
        createdAt: '',
      },
    ],
    takes: [take({})],
    events: [],
    ...over,
  }
}

describe('VoicePage (OCV5-593 FE-3)', () => {
  test('lines with voiced count, locked narrator, design / clone open (FE-4)', () => {
    render(
      <VoicePage
        onReload={() => {}}
        auth={auth}
        view={view()}
        providers={prov('ready', 'unconfigured')}
        onOpenShot={() => {}}
      />,
    )
    expect(screen.getAllByTestId('studio-line')).toHaveLength(2)
    expect(screen.getByText('1 / 2 已配')).toBeInTheDocument()
    expect(screen.getAllByText('旁白 · 沉稳男声').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /一句话设计/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: /上传克隆/ })).toBeEnabled()
    expect(screen.getByRole('button', { name: '试听：它听见了什么？' })).toBeDisabled()
    expect(screen.queryByTestId('unconfigured-voice')).not.toBeInTheDocument()
  })

  test('voice without a ready provider shows "未配置", never an error', () => {
    render(
      <VoicePage
        onReload={() => {}}
        auth={auth}
        view={view()}
        providers={prov('unconfigured', 'unconfigured')}
        onOpenShot={() => {}}
      />,
    )
    expect(screen.getByTestId('unconfigured-voice')).toHaveTextContent('配音未配置')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('FinalPage (OCV5-593 FE-3)', () => {
  test('empty state before compose; download disabled', () => {
    render(<FinalPage auth={auth} view={view()} onOpenBoard={() => {}} />)
    expect(screen.getByText('还没有成片')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /下载 mp4/ })).toBeDisabled()
  })

  test('the composed file is downloadable; QA and the ledger total show', async () => {
    const v = view({
      takes: [
        take({}),
        take({
          id: 'f1',
          ownerKind: 'final',
          ownerId: 'p',
          version: 2,
          costCredits: '20',
          qa: {
            passed: true,
            character: 0.88,
            loudnessLufs: -16.1,
            glitches: 0,
            moderation: 'pass',
          },
        }),
      ],
    })
    render(<FinalPage auth={auth} view={v} onOpenBoard={() => {}} />)
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /下载 mp4/ })).toHaveAttribute(
        'href',
        `/blob/${'a'.repeat(64)}`,
      ),
    )
    expect(screen.getByText('文件检查通过')).toBeInTheDocument()
    expect(screen.getByText('尚未完成音画审片')).toBeInTheDocument()
    expect(screen.queryByText('质量评估全部通过')).not.toBeInTheDocument()
    expect(screen.getByText('-16.1 LUFS')).toBeInTheDocument()
    expect(screen.getByText('已用 742 积分')).toBeInTheDocument()
    expect(screen.queryByText('742 / 2,000')).not.toBeInTheDocument()
  })
})

describe('compose has no fixed fee (user 2026-10-23 21:42)', () => {
  test('a free compose take is not listed as a cost, and the page says compose is billed by agent usage', () => {
    const takes = [
      take({ ownerKind: 'bible', provider: 'GPT Image', costCredits: '50' }),
      take({
        id: 'fin',
        ownerKind: 'final',
        ownerId: 'p',
        provider: 'compose',
        costCredits: '0',
        blobSha: 'f'.repeat(64),
      }),
    ]
    expect(costBreakdown(takes).map((r) => r.label)).toEqual(['设定图 · GPT Image'])
    render(<FinalPage auth={auth} view={view({ takes })} onOpenBoard={() => {}} />)
    expect(screen.getByTestId('compose-fee-note')).toHaveTextContent(
      '成片合成由导演助手完成，按导演助手实际用量计费，不另收固定费用。',
    )
    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/合成[^。]{0,12}\d+\s*积分/)
    expect(text).not.toContain('10 积分')
  })
})

describe('export re-compose is free (user 2026-10-23 22:13)', () => {
  test('the export says switching format re-composes for free, and never shows a price', () => {
    const takes = [
      take({
        id: 'fin',
        ownerKind: 'final',
        ownerId: 'p',
        provider: 'compose',
        costCredits: '0',
        blobSha: 'f'.repeat(64),
      }),
    ]
    render(<FinalPage auth={auth} view={view({ takes })} onOpenBoard={() => {}} />)
    expect(screen.getByTestId('export-free-note')).toHaveTextContent(
      '切换规格（分辨率、竖屏、字幕方式）会重新合成一次，免费，不收任何费用。',
    )
    for (const label of ['竖屏 9:16', '.srt', '720p', '无字幕']) {
      fireEvent.click(screen.getByRole('button', { name: label }))
      expect(screen.getByTestId('export-format-note')).toHaveTextContent('免费')
      expect(screen.getByTestId('export-format-note').textContent).not.toMatch(/\d+\s*积分/)
    }
  })
})

describe('costBreakdown', () => {
  test('groups by kind and provider in pipeline order, skips unfinished and free takes', () => {
    const rows = costBreakdown([
      take({ ownerKind: 'shot_video', provider: 'Muse', costCredits: '50' }),
      take({ ownerKind: 'shot_video', provider: 'Muse', costCredits: '50' }),
      take({ ownerKind: 'bible', provider: 'GPT Image', costCredits: '50' }),
      take({ ownerKind: 'line', costCredits: '1' }),
      take({ ownerKind: 'shot_video', provider: 'Muse', costCredits: '50', status: 'running' }),
      take({ ownerKind: 'final', provider: '', costCredits: '0' }),
    ])
    expect(rows).toEqual([
      { label: '设定图 · GPT Image', count: 1, credits: 50 },
      { label: '视频 · Muse', count: 2, credits: 100 },
      { label: '配音 · minimax-speech', count: 1, credits: 1 },
    ])
  })

  test('OCV5-1520: maps DAG minimax-speech bible takes to 配音 rather than 设定图', () => {
    const rows = costBreakdown([
      take({ ownerKind: 'bible', provider: 'minimax-speech', op: 'tts', costCredits: '1' }),
      take({ ownerKind: 'bible', provider: 'flow-image', op: 'image.generate', costCredits: '10' }),
    ])
    expect(rows).toEqual([
      { label: '设定图 · flow-image', count: 1, credits: 10 },
      { label: '配音 · minimax-speech', count: 1, credits: 1 },
    ])
  })
})

describe('FE-3 code r1 fixes', () => {
  test('final QA judges every item; failing ones are not ticked', () => {
    const v = view({
      takes: [
        take({
          id: 'f1',
          ownerKind: 'final',
          ownerId: 'p',
          version: 1,
          qa: { passed: false, character: 0.9, glitches: 3, moderation: 'fail' },
        }),
      ],
    })
    render(<FinalPage auth={auth} view={v} onOpenBoard={() => {}} />)
    expect(screen.queryByText('质量评估全部通过')).not.toBeInTheDocument()
    expect(screen.getAllByRole('img', { name: '通过' })).toHaveLength(1)
    expect(screen.getAllByRole('img', { name: '未达标' })).toHaveLength(2)
    expect(screen.getByText('3 处')).toBeInTheDocument()
    expect(screen.getByText('未通过')).toBeInTheDocument()
  })
})
