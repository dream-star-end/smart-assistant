import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const requestExport = vi.fn()
const approve = vi.fn()
vi.mock('../../lib/studio/api', () => ({
  studioApi: {
    blobTicket: vi.fn(async (_a: unknown, sha: string) => ({
      url: `/blob/${sha}`,
      expiresInSeconds: 900,
    })),
    requestExport: (...args: unknown[]) => requestExport(...args),
    approve: (...args: unknown[]) => approve(...args),
  },
  studioErrorText: () => '出错了',
  StudioApiError: class StudioApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message)
    }
  },
}))

import { StudioApiError } from '../../lib/studio/api'
import type { FilmCredit, StudioProjectView, StudioTake } from '../../lib/studio/types'
import { FinalPage } from './pages/Final'

const auth = { snapshot: () => ({ token: 't', epoch: 1 }) } as never

const film = (over: Partial<StudioTake> & { key?: string; srtSha?: string }): StudioTake => {
  const { key = '1080p-burn', srtSha, ...rest } = over
  const [resolution, subtitles] = key.split('-') as ['1080p', 'burn']
  return {
    id: `f-${key}`,
    ownerKind: 'final',
    ownerId: 'p',
    version: 1,
    provider: 'compose',
    model: 'ffmpeg',
    op: 'compose',
    status: 'succeeded',
    errorCode: null,
    costCredits: '0',
    qa: null,
    blobSha: `${key.length}`.padEnd(64, 'b'),
    createdAt: '',
    finishedAt: null,
    final: {
      variant: { resolution, subtitles },
      variantKey: key,
      credits: [],
      srtSha: srtSha ?? null,
    },
    ...rest,
  }
}

function view(takes: StudioTake[], status = 'done'): StudioProjectView {
  return {
    project: {
      id: 'p',
      title: '冬日来客',
      status,
      aspect: '16:9',
      fps: 24,
      budgetCredits: '2000',
      spentCredits: '742',
      reservedCredits: '0',
    } as never,
    shots: [],
    lines: [],
    assets: [],
    takes,
    events: [],
  }
}

beforeEach(() => {
  requestExport.mockReset()
  approve.mockReset()
})
afterEach(cleanup)

describe('final page export (OCV5-593 FE-6)', () => {
  test('the newest film downloads as its own format; the picker starts on it', async () => {
    render(
      <FinalPage
        auth={auth}
        view={view([film({ key: 'vertical-srt', srtSha: 'c'.repeat(64) })])}
        onOpenBoard={() => {}}
      />,
    )
    expect(screen.getByRole('button', { name: '竖屏 9:16' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: '.srt' })).toHaveAttribute('aria-pressed', 'true')
    await waitFor(() => expect(screen.getByTestId('final-download')).toBeInTheDocument())
    expect(screen.getByTestId('final-download').getAttribute('download')).toBe(
      '冬日来客-v1-vertical-srt.mp4',
    )
    await waitFor(() =>
      expect(screen.getByTestId('final-srt')).toHaveAttribute('href', `/blob/${'c'.repeat(64)}`),
    )
    expect(screen.queryByTestId('final-export')).toBeNull()
  })

  test('another format asks the server; a reused film downloads at once', async () => {
    const other = film({ id: 'old720', key: '720p-burn', version: 1 })
    const latest = film({ id: 'new', key: '1080p-burn', version: 2 })
    requestExport.mockResolvedValue({ reused: true, takeId: 'old720' })
    const onReload = vi.fn()
    render(
      <FinalPage
        auth={auth}
        view={view([latest, other])}
        onOpenBoard={() => {}}
        onReload={onReload}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    // Not known current until the server says so (the old 720p may predate a music change).
    expect(screen.queryByTestId('final-download')).toBeNull()
    await act(async () => {
      fireEvent.click(screen.getByTestId('final-export'))
    })
    expect(requestExport).toHaveBeenCalledWith(auth, 'p', {
      resolution: '720p',
      subtitles: 'burn',
    })
    expect(onReload).toHaveBeenCalled()
    await waitFor(() =>
      expect(screen.getByTestId('final-download').getAttribute('download')).toBe(
        '冬日来客-v1-720p-burn.mp4',
      ),
    )
  })

  test('a queued re-compose waits, then hands out the new film when it lands', async () => {
    requestExport.mockResolvedValue({ queued: true })
    const first = film({ id: 'f1', key: '1080p-burn', version: 1 })
    const { rerender } = render(
      <FinalPage auth={auth} view={view([first])} onOpenBoard={() => {}} />,
    )
    fireEvent.click(screen.getByRole('button', { name: '无字幕' }))
    await act(async () => {
      fireEvent.click(screen.getByTestId('final-export'))
    })
    expect(screen.getByTestId('export-format-note')).toHaveTextContent(
      '正在按这个规格重新合成（免费）',
    )
    expect(screen.queryByTestId('final-export')).toBeNull()
    rerender(
      <FinalPage
        auth={auth}
        view={view([film({ id: 'f2', key: '1080p-none', version: 2 }), first])}
        onOpenBoard={() => {}}
      />,
    )
    await waitFor(() =>
      expect(screen.getByTestId('final-download').getAttribute('download')).toBe(
        '冬日来客-v2-1080p-none.mp4',
      ),
    )
  })

  test('a late detached export stops waiting but never replaces the current film', async () => {
    requestExport.mockResolvedValue({ queued: true })
    const first = film({ id: 'current' })
    const archived = film({ id: 'archived', key: '720p-burn', version: 2 })
    archived.final!.detached = true
    const { rerender } = render(<FinalPage auth={auth} view={view([first])} onOpenBoard={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => { fireEvent.click(screen.getByTestId('final-export')) })
    expect(screen.queryByTestId('final-export')).toBeNull()
    rerender(<FinalPage auth={auth} view={view([first, archived])} onOpenBoard={() => {}} />)
    expect(screen.getByTestId('export-format-note')).toHaveTextContent('已保留原版本')
    expect(screen.getByText('成片 v1')).toBeInTheDocument()
    expect(screen.queryByTestId('final-download')).toBeNull()
    expect(screen.getByTestId('final-export')).toBeEnabled()
  })

  test('a film being composed for the format shows as in progress', () => {
    const running = film({ id: 'r', key: 'vertical-burn', version: 2, status: 'running' })
    if (running.final) running.final = { ...running.final, variantKey: null }
    render(
      <FinalPage
        auth={auth}
        view={view([running, film({ id: 'f1', version: 1 })])}
        onOpenBoard={() => {}}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '竖屏 9:16' }))
    expect(screen.getByText('正在按这个规格合成…')).toBeInTheDocument()
    expect(screen.queryByTestId('final-export')).toBeNull()
  })

  test('no other format before the film is done', () => {
    render(<FinalPage auth={auth} view={view([film({})], 'composing')} onOpenBoard={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    expect(screen.queryByTestId('final-export')).toBeNull()
    expect(screen.getByTestId('export-format-note')).toHaveTextContent('成片完成后')
  })

  test('P0-5: workflow projects with a compose_cut node unlock format switching even when status is draft', async () => {
    const onRecomposeWorkflow = vi.fn(async () => {})
    requestExport.mockResolvedValue({ queued: true })
    const wfView = view([film({ id: 'f-wf', ownerId: 'n-compose', key: '1080p-burn', version: 1 })], 'draft')
    wfView.workflow = {
      nodes: [
        {
          id: 'n-compose',
          kind: 'compose_cut',
          label: '多轨合成导出',
          position: { x: 0, y: 0 },
          config: {},
          status: 'succeeded',
          activeTakeId: 'f-wf',
          createdAt: '',
          updatedAt: '',
        } as never,
      ],
      edges: [],
      timeline: { clips: [], audioTracks: [], resolution: '1080p', subtitles: 'burn' },
    } as never
    render(
      <FinalPage
        auth={auth}
        view={wfView}
        onOpenBoard={() => {}}
        onRecomposeWorkflow={onRecomposeWorkflow}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    const btn = screen.getByTestId('final-export')
    expect(btn).toBeEnabled()
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(requestExport).toHaveBeenCalledWith(auth, 'p', { resolution: '720p', subtitles: 'burn', composeNodeId: 'n-compose' })
    expect(onRecomposeWorkflow).not.toHaveBeenCalled()
  })

  test('a new direct cut with all media ready uses the first-compose action without asking for a prior film', async () => {
    const v = view([], 'draft')
    v.workflow = {
      nodes: [{ id: 'cut', kind: 'compose_cut', status: 'idle', config: {} }, { id: 'shot', kind: 'gen_video', status: 'succeeded' }],
      edges: [{ sourceNodeId: 'shot', targetNodeId: 'cut', targetPort: 'video' }], timeline: {},
    } as never
    const onRecomposeWorkflow = vi.fn()
    render(<FinalPage auth={auth} view={v} onRecomposeWorkflow={onRecomposeWorkflow} onOpenBoard={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '竖屏 9:16' }))
    await act(async () => { fireEvent.click(screen.getByTestId('final-export')) })
    expect(onRecomposeWorkflow).toHaveBeenCalledWith({ resolution: 'vertical', subtitles: 'burn', composeNodeId: 'cut' })
    expect(requestExport).not.toHaveBeenCalled()
  })

  test('a legacy storyboard keeps legacy export until its first explicit saved cut', async () => {
    const v = view([film({ id: 'legacy', ownerId: 'p', key: '1080p-burn', version: 1 })])
    v.shots = [{ id: 'shot', ordinal: 0, status: 'ready', spec: {}, activeTakeId: 'take' }]
    v.workflow = {
      nodes: [{
        id: 'cut', projectId: 'p', kind: 'compose_cut', label: '合成',
        position: { x: 0, y: 0 }, config: {}, status: 'succeeded',
        activeTakeId: 'legacy', stale: true, outputData: null, lastError: null,
        progress: 100, progressLabel: '', groupId: null, createdAt: '', updatedAt: '',
      }],
      directorTurns: [], edges: [],
      timeline: { clips: [], audioTracks: [], resolution: '1080p', subtitles: 'burn' },
    }
    requestExport.mockResolvedValue({ queued: true })
    const { rerender } = render(<FinalPage auth={auth} view={v} onOpenBoard={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => { fireEvent.click(screen.getByTestId('final-export')) })
    expect(requestExport.mock.calls[0]?.[2]).not.toHaveProperty('composeNodeId')
    const edited: StudioProjectView = { ...v, workflow: { ...v.workflow, timeline: {
      ...v.workflow.timeline, composeNodeId: 'cut', revisionId: 'r1',
    } } }
    rerender(<FinalPage auth={auth} view={edited} onOpenBoard={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => { fireEvent.click(screen.getByTestId('final-export')) })
    expect(requestExport.mock.calls[1]?.[2]).toMatchObject({ composeNodeId: 'cut', revisionId: 'r1' })
  })

  test('branch selection pins the visible film, its review and its exported revision', async () => {
    const a = film({ id: 'fa', ownerId: 'a', version: 9 })
    a.final!.revisionId = 'a-saved'
    const b = film({ id: 'fb', ownerId: 'b', version: 2 })
    const v = view([a, b])
    const review = {
      verdict: 'pass', summary: '第 2 镜接缝正常', takeId: 'fb', blobSha: b.blobSha,
      reviewMode: 'frames_and_audio', audioInspected: true, coverage: { sampleTimesSec: [0.1, 3.5], audioDurationSec: 3.5 },
    }
    v.workflow = {
      nodes: [a, b].map(t => ({
        id: t.ownerId, kind: 'compose_cut', activeTakeId: t.id, label: t.id,
        outputData: { takeId: t.id, blobSha: t.blobSha, finalAvReview: review },
      })),
      edges: [], timeline: { composeNodeId: 'b', revisionId: 'r1' },
      branchTimelines: { a: { composeNodeId: 'a', revisionId: 'a-saved' } },
    } as never
    const onComposeChange = vi.fn()
    requestExport.mockResolvedValue({ queued: true })
    render(<FinalPage auth={auth} view={v} onComposeChange={onComposeChange} onOpenBoard={() => {}} />)
    expect(screen.getByText('成片 v2')).toBeInTheDocument()
    expect(screen.getByText('有修改未导出')).toBeInTheDocument()
    expect(screen.getByTestId('final-av-review')).toHaveTextContent('抽查 2 帧')
    expect(screen.getByTestId('final-av-review')).toHaveTextContent('实听前 3.5 秒')
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => { fireEvent.click(screen.getByTestId('final-export')) })
    expect(requestExport).toHaveBeenCalledWith(auth, 'p', { composeNodeId: 'b', revisionId: 'r1', resolution: '720p', subtitles: 'burn' })
    fireEvent.change(screen.getByRole('combobox', { name: '成片分支' }), { target: { value: 'a' } })
    expect(onComposeChange).toHaveBeenCalledWith('a')
    expect(screen.getByText('成片 v9')).toBeInTheDocument()
    expect(screen.queryByText('有修改未导出')).toBeNull()
    expect(screen.queryByText('第 2 镜接缝正常')).toBeNull()
    expect(screen.getByTestId('final-av-review')).toHaveTextContent('尚未完成音画审片')
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => { fireEvent.click(screen.getByTestId('final-export')) })
    expect(requestExport).toHaveBeenLastCalledWith(auth, 'p', {
      composeNodeId: 'a', revisionId: 'a-saved', resolution: '720p', subtitles: 'burn',
    })
  })

  test('without an explicit target, multiple cuts never silently export the newest one', () => {
    const v = view([film({ id: 'fa', ownerId: 'a' }), film({ id: 'fb', ownerId: 'b', version: 3 })])
    v.workflow = { nodes: ['a', 'b'].map(id => ({ id, label: id, kind: 'compose_cut' })), edges: [], timeline: {} } as never
    render(<FinalPage auth={auth} view={v} onOpenBoard={() => {}} />)
    expect(screen.getByRole('combobox', { name: '成片分支' })).toHaveValue('')
    expect(screen.queryByTestId('final-download')).toBeNull()
    expect(screen.queryByTestId('final-export')).toBeNull()
  })

  test('probe-only success is not a creative pass; a stale report cannot authorize the visible film', () => {
    const t = film({ id: 'new', qa: { hasVideo: true, passed: true, hasAudio: false, audioExpected: true } })
    t.final!.finalAvReview = { blobSha: 'wrong', takeId: 'new', verdict: 'pass', summary: '过期证据' }
    const { rerender } = render(<FinalPage auth={auth} view={view([t])} onOpenBoard={() => {}} />)
    expect(screen.getByText('文件检查通过')).toBeInTheDocument()
    expect(screen.queryByText('质量评估全部通过')).toBeNull()
    expect(screen.queryByText('过期证据')).toBeNull()
    expect(screen.getByTestId('final-av-review')).toHaveTextContent('需要声音但未检测到音轨')
    t.final!.finalAvReview = { blobSha: t.blobSha, takeId: t.id, verdict: 'unverified', autoPolished: true, summary: '返修第 2 镜' }
    rerender(<FinalPage auth={auth} view={view([t])} onOpenBoard={() => {}} />)
    expect(screen.getByTestId('final-av-review')).toHaveTextContent('返修待复核')
  })

  test('continuity checks seek the compared occurrences and draft a scoped recheck without forwarding model instructions', async () => {
    const t = film({ id: 'movie', ownerId: 'cut' })
    t.final!.revisionId = 'r1'
    t.final!.finalAvReview = {
      verdict: 'revise', takeId: t.id, blobSha: t.blobSha, revisionId: 'r1',
      summary: '应复核团圆镜头', reviewMode: 'native_video', coverage: { durationSec: 60.5, videoDurationSec: 60.5 },
      continuity: [
        { category: 'age', number: 10, atSec: 47.5, sourceSec: 2, compare: { number: 2, atSec: 11 },
          evidence: '父亲鬓角变化不明显', suggestion: '模型建议重拍所有镜头' },
        { category: 'action', number: 9, atSec: 75, sourceSec: 2, evidence: '越界', suggestion: '略' },
      ],
    }
    const v = view([t])
    v.workflow = {
      nodes: [{ id: 'cut', kind: 'compose_cut', outputData: { takeId: t.id, blobSha: t.blobSha } }],
      edges: [], timeline: { composeNodeId: 'cut', revisionId: 'r1' },
    } as never
    const onAskReview = vi.fn()
    const page = () => <FinalPage auth={auth} view={v} onAskReview={onAskReview} onOpenBoard={() => {}} />
    const { rerender } = render(page())
    expect(await screen.findByRole('region', { name: '跨镜头复核' })).toHaveTextContent('父亲鬓角变化不明显')
    expect(screen.queryByText('越界')).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: /定位第 10 镜/ }))
    expect(screen.getByLabelText('成片')).toHaveProperty('currentTime', 47.5)
    fireEvent.click(screen.getByRole('button', { name: /对照第 2 镜/ }))
    expect(screen.getByLabelText('成片')).toHaveProperty('currentTime', 11)
    expect(onAskReview).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /复核第 10 镜/ }))
    expect(onAskReview).toHaveBeenCalledWith('cut', expect.stringMatching(/movie.*年龄阶段.*47.5.*对照第 2 镜.*不重拍/))
    expect(onAskReview.mock.calls[0]?.[1]).not.toContain('重拍所有')
    expect(requestExport).not.toHaveBeenCalled()
    t.final!.revisionId = 'r2'
    rerender(page())
    expect(screen.queryByRole('region', { name: '跨镜头复核' })).toBeNull()
  })

  test('post-polish review is opt-in, scoped to this take and does not queue another export', async () => {
    const t = film({ id: 'film', ownerId: 'cut' })
    const late = film({ id: 'late', ownerId: 'cut', version: 10 })
    late.final!.detached = true
    t.final!.revisionId = 'rev'
    t.final!.finalAvReview = {
      verdict: 'unverified', autoPolished: true, takeId: t.id, blobSha: t.blobSha, revisionId: 'rev',
      summary: '返修第 2 镜', recheckSpans: [{ number: 2, startSec: 3.5, endSec: 10 }],
    }
    const v = view([t, late])
    v.workflow = {
      nodes: [{ id: 'cut', kind: 'compose_cut', outputData: { takeId: t.id, blobSha: t.blobSha } }],
      edges: [], timeline: { composeNodeId: 'cut', revisionId: 'rev' },
    } as never
    const onAskReview = vi.fn()
    const { rerender } = render(<FinalPage auth={auth} view={v} reviewEnabled={false} onAskReview={onAskReview} onOpenBoard={() => {}} />)
    expect(screen.queryByRole('button', { name: '请导演复核' })).toBeNull()
    expect(screen.getByTestId('final-av-review')).toHaveTextContent('返修待复核')
    expect(await screen.findByTestId('final-download')).toHaveAttribute('href', `/blob/${t.blobSha}`)
    expect(screen.getByRole('button', { name: /定位第 2 镜/ })).toBeEnabled()
    rerender(<FinalPage auth={auth} view={v} onAskReview={onAskReview} onOpenBoard={() => {}} />)
    expect(screen.getByText('成片 v1')).toBeInTheDocument()
    expect(onAskReview).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: /定位第 2 镜/ }))
    expect(screen.getByLabelText('成片')).toHaveProperty('currentTime', 3.5)
    fireEvent.click(screen.getByRole('button', { name: '请导演复核' }))
    expect(onAskReview).toHaveBeenCalledWith('cut', expect.stringMatching(/film.*第 2 镜.*3.5–10 秒.*不重拍/))
    expect(requestExport).not.toHaveBeenCalled()
  })

  test('a failed export request is reported and can be retried', async () => {
    requestExport.mockRejectedValueOnce(new StudioApiError(409, 'STUDIO_NOT_DONE', 'not done'))
    render(<FinalPage auth={auth} view={view([film({})])} onOpenBoard={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    fireEvent.click(screen.getByTestId('final-export'))
    await waitFor(() => expect(requestExport).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('final-export')).not.toBeDisabled())
  })
})

describe('final page export review r1', () => {
  test('a confirmed film stops counting once a newer film lands (it may carry new music)', async () => {
    requestExport.mockResolvedValueOnce({ reused: true, takeId: 'old720' })
    const other = film({ id: 'old720', key: '720p-burn', version: 1 })
    const latest = film({ id: 'new', key: '1080p-burn', version: 2 })
    const { rerender } = render(
      <FinalPage auth={auth} view={view([latest, other])} onOpenBoard={() => {}} />,
    )
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => {
      fireEvent.click(screen.getByTestId('final-export'))
    })
    await waitFor(() => expect(screen.getByTestId('final-download')).toBeInTheDocument())
    // Reconnected straight into done: a newer film exists (another client changed the music).
    rerender(
      <FinalPage
        auth={auth}
        view={view([film({ id: 'newer', key: '1080p-burn', version: 3 }), latest, other])}
        onOpenBoard={() => {}}
      />,
    )
    expect(screen.queryByTestId('final-download')).toBeNull()
    expect(screen.getByTestId('final-export')).toBeInTheDocument()
  })

  test('a re-compose that failed ends the wait and can be asked again', async () => {
    requestExport.mockResolvedValueOnce({ queued: true })
    const first = film({ id: 'f1', version: 1 })
    const { rerender } = render(
      <FinalPage auth={auth} view={view([first])} onOpenBoard={() => {}} />,
    )
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => {
      fireEvent.click(screen.getByTestId('final-export'))
    })
    expect(screen.queryByTestId('final-export')).toBeNull()
    rerender(
      <FinalPage
        auth={auth}
        view={view([
          film({ id: 'f2', key: '720p-burn', version: 2, status: 'failed', blobSha: null }),
          first,
        ])}
        onOpenBoard={() => {}}
      />,
    )
    expect(screen.getByTestId('final-export')).toBeInTheDocument()
    expect(screen.getByTestId('export-format-note')).toHaveTextContent('可以再试一次（免费）')
  })

  test('asking again after a failure is not ended by that old failure (r2 P1)', async () => {
    requestExport.mockResolvedValueOnce({ queued: true })
    const first = film({ id: 'f1', version: 1 })
    const failedBefore = film({
      id: 'f2',
      key: '720p-burn',
      version: 2,
      status: 'failed',
      blobSha: null,
    })
    render(<FinalPage auth={auth} view={view([failedBefore, first])} onOpenBoard={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: '720p' }))
    await act(async () => {
      fireEvent.click(screen.getByTestId('final-export'))
    })
    // The new attempt has no take yet; the old failure (v2) must not end this wait.
    expect(screen.queryByTestId('final-export')).toBeNull()
    expect(screen.getByTestId('export-format-note')).toHaveTextContent('正在按这个规格重新合成')
  })

  test('while a re-compose is only queued the page keeps reloading', async () => {
    vi.useFakeTimers()
    try {
      requestExport.mockResolvedValueOnce({ queued: true })
      const onReload = vi.fn()
      render(
        <FinalPage
          auth={auth}
          view={view([film({})])}
          onOpenBoard={() => {}}
          onReload={onReload}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: '720p' }))
      await act(async () => {
        fireEvent.click(screen.getByTestId('final-export'))
      })
      expect(onReload).toHaveBeenCalledTimes(1)
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100)
      })
      expect(onReload).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('final page credits (OCV5-593 FE-6, d14)', () => {
  const credit: FilmCredit = {
    kind: 'music',
    title: 'Wallpaper',
    attributionText:
      '"Wallpaper" Kevin MacLeod (incompetech.com)\nLicensed under Creative Commons: By Attribution 4.0 License',
    license: 'CC BY 4.0',
  }

  test('each CC BY item with its licence, the exact attribution and a credits.txt', async () => {
    const created: Blob[] = []
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = vi.fn((b: Blob) => {
      created.push(b)
      return 'blob:credits'
    }) as never
    URL.revokeObjectURL = vi.fn()
    try {
      const f = film({})
      if (f.final) f.final = { ...f.final, credits: [credit] }
      render(<FinalPage auth={auth} view={view([f])} onOpenBoard={() => {}} />)
      const box = screen.getByTestId('final-credits')
      expect(box).toHaveTextContent('Wallpaper')
      expect(box).toHaveTextContent('CC BY 4.0')
      expect(box).toHaveTextContent('必须署名')
      expect(box).toHaveTextContent('"Wallpaper" Kevin MacLeod (incompetech.com)')
      expect(screen.getByTestId('final-credits-txt')).toHaveAttribute(
        'download',
        '冬日来客-credits.txt',
      )
      const text = await created[0]!.text()
      expect(text).toContain(credit.attributionText)
      expect(text).toContain('协议：CC BY 4.0')
    } finally {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })

  test('a film without CC BY material says so', () => {
    render(<FinalPage auth={auth} view={view([film({})])} onOpenBoard={() => {}} />)
    expect(screen.getByTestId('final-credits')).toHaveTextContent('这支片没有需要署名的素材')
  })
})

describe('a failed director compose (INC-20261027-STUDIO-COMPOSE-FAILED-NO-RETRY)', () => {
  test('the final page says the compose failed, free, and 重新合成 hands it back to the director', async () => {
    approve.mockResolvedValue({})
    const reload = vi.fn()
    const v = view([film({ status: 'failed', blobSha: null, version: 2 })], 'awaiting_user')
    ;(v.project as { settings: Record<string, unknown> }).settings = { awaitingReason: 'compose_failed' }
    render(<FinalPage auth={auth} view={v} onOpenBoard={() => {}} onReload={reload} />)
    const banner = screen.getByTestId('compose-failed')
    expect(banner).toHaveTextContent('成片没有合成成功，没有扣费')
    fireEvent.click(screen.getByRole('button', { name: /重新合成/ }))
    await waitFor(() => expect(approve).toHaveBeenCalledWith(auth, 'p'))
    await waitFor(() => expect(reload).toHaveBeenCalled())
  })

  test('nothing is offered while the film is fine or waiting on something else', () => {
    const v = view([film({})], 'awaiting_user')
    ;(v.project as { settings: Record<string, unknown> }).settings = { awaitingReason: 'needs_user' }
    render(<FinalPage auth={auth} view={v} onOpenBoard={() => {}} />)
    expect(screen.queryByTestId('compose-failed')).toBeNull()
  })
})
