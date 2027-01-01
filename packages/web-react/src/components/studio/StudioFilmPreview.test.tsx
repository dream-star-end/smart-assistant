import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { __resetBlobTickets } from '../../hooks/useBlobUrl'
import { createMemoryAuthSession } from '../../lib/authSession'
import { planClipTrial } from '../../lib/studio/clipTrial'
import { filmBoard, filmSpans, previewBranch, previewDraft } from '../../lib/studio/filmPreview'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import type { WorkflowGraphPatch, WorkflowNode } from '../../lib/studio/workflowTypes'
import { StudioFilmPreview } from './StudioFilmPreview'

const calls = vi.hoisted(() =>
  vi.fn(async (_auth: unknown, sha: string) => ({ url: `/t/${sha}`, expiresInSeconds: 900 })),
)
vi.mock('../../lib/studio/api', () => ({ studioApi: { blobTicket: calls } }))

function node(
  id: string,
  kind: WorkflowNode['kind'],
  config: WorkflowNode['config'] = {},
): WorkflowNode {
  return {
    id,
    projectId: 'p',
    label: id,
    kind,
    config,
    position: { x: 0, y: 0 },
    status: 'idle',
    stale: false,
    activeTakeId: null,
    outputData: null,
    lastError: null,
    progress: 0,
    progressLabel: '',
    groupId: null,
    createdAt: '',
    updatedAt: '',
  }
}

function take(
  id: string,
  ownerId: string,
  ownerKind: StudioTake['ownerKind'],
  durationMs: number,
): StudioTake {
  return {
    id,
    ownerKind,
    ownerId,
    version: 3,
    provider: '',
    model: '',
    op: '',
    status: 'succeeded',
    errorCode: null,
    costCredits: '0',
    qa: null,
    blobSha: `${id}Sha`,
    durationMs,
    createdAt: '',
    finishedAt: null,
  }
}

function fixture(): StudioProjectView {
  const cut = node('cut', 'compose_cut')
  const nodes = [
    cut,
    node('intro', 'gen_video', { durationSec: 5, prompt: '全景' }),
    node('outro', 'gen_video', { durationSec: 5, prompt: '收尾' }),
    node('anchor', 'gen_image'),
    node('voice1', 'gen_tts', { text: '旁白一' }),
    node('voice2', 'gen_tts', { text: '旁白二' }),
  ]
  const edges = [
    ['intro', 'cut', 'video'],
    ['outro', 'cut', 'video'],
    ['anchor', 'intro', 'image'],
    ['voice1', 'cut', 'audio'],
    ['voice2', 'cut', 'audio'],
  ].map(([sourceNodeId, targetNodeId, targetPort], i) => ({
    id: `e${i}`,
    projectId: 'p',
    sourceNodeId: sourceNodeId!,
    targetNodeId: targetNodeId!,
    targetPort: targetPort!,
    sourcePort: targetPort!,
  }))
  return {
    project: {
      id: 'p',
      title: '测试',
      brief: '',
      status: 'awaiting_user',
      autonomy: 'confirm',
      aspect: '16:9',
      fps: 24,
      targetSec: 10,
      budgetCredits: '0',
      spentCredits: '0',
      reservedCredits: '0',
      settings: {},
      rev: 8,
      createdAt: '',
      updatedAt: '',
    },
    shots: [],
    lines: [],
    takes: [],
    assets: [],
    events: [],
    workflow: {
      nodes,
      edges,
      directorTurns: [],
      timeline: { clips: [], audioTracks: [], resolution: '1080p', subtitles: 'burn' },
    },
  }
}

const auth = createMemoryAuthSession(() => {})
const button = (name: RegExp) => screen.getByRole('button', { name })
beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  calls.mockClear()
  __resetBlobTickets()
})

describe('Film storyboard and targeted revision', () => {
  test('legacy proposals keep all shots in order, including those beyond the first sixteen', () => {
    const view = fixture()
    view.workflow = undefined
    view.shots = Array.from({ length: 17 }, (_, i) => ({
      id: String(i),
      ordinal: i,
      spec: { title: `场景${i}`, durationSec: 3 },
      status: 'planned' as const,
      activeTakeId: null,
    })).reverse()
    view.lines = [
      {
        id: 'l',
        shotId: '16',
        ordinal: 0,
        speakerAssetId: null,
        text: '再见',
        emotion: null,
        speed: null,
        status: 'planned' as const,
        activeTakeId: null,
      },
    ]
    const board = filmBoard(view)
    // Old projects can have a skeleton generated before the plan arrived.
    const old = fixture().workflow!
    expect(
      filmBoard(
        {
          ...view,
          workflow: old,
          project: { ...view.project, settings: { awaitingReason: 'approve_plan' } },
        },
        old.nodes[0],
      ).frames,
    ).toEqual(board.frames)
    expect(board.frames).toHaveLength(17)
    expect(board.frames.at(-1)).toMatchObject({
      startSec: 48,
      title: '场景16',
      line: '再见',
      estimated: true,
    })
  })

  test('placeholder playback advances, pauses and appends a local draft without a generation or ticket', () => {
    vi.useFakeTimers()
    const draft = vi.fn()
    render(<StudioFilmPreview auth={auth} view={fixture()} onAskDirector={draft} />)
    expect(screen.getByText('分镜占位')).toBeVisible()
    expect(screen.getByText('旁白 · 旁白一')).toBeVisible()
    fireEvent.click(button(/播放预演/))
    act(() => {
      vi.advanceTimersByTime(5400)
    })
    expect(screen.getByText('旁白 · 旁白二')).toBeVisible()
    fireEvent.click(button(/在这里提意见/))
    expect(button(/播放预演/)).toBeEnabled()
    expect(draft).toHaveBeenCalledWith({
      nodeId: 'outro',
      prompt: expect.stringContaining('第 2 镜'),
    })
    expect(calls).not.toHaveBeenCalled()
  })

  test('resolved first frames and narration reuse selected takes; explicit manual clear does not refill tracks', async () => {
    const view = fixture()
    const graph = view.workflow!
    const cut = graph.nodes[0]!
    graph.nodes[3]!.activeTakeId = 'photo'
    graph.nodes[4]!.activeTakeId = 'narration'
    graph.nodes[5]!.activeTakeId = 'end'
    view.takes.push(
      take('photo', 'anchor', 'bible', 0),
      take('narration', 'voice1', 'bible', 2000),
      take('end', 'voice2', 'bible', 2000),
    )
    const board = filmBoard(view, cut)
    expect(board.duration).toBe(9.65)
    expect(board.voices.map((v) => v.start)).toEqual([0.15, 4.8])
    render(<StudioFilmPreview view={view} auth={auth} />)
    expect(await screen.findByRole('img', { name: 'intro' })).toHaveAttribute('src', '/t/photoSha')
    fireEvent.change(screen.getByRole('slider'), { target: { value: '0.5' } })
    expect(await screen.findByLabelText('预演旁白')).toHaveAttribute('src', '/t/narrationSha')
    graph.timeline.audioMode = 'manual'
    graph.timeline.audioTracks = [
      {
        id: 'selected',
        kind: 'voice',
        label: '选中旁白',
        nodeId: 'voice2',
        durationSec: 2,
        gain: 1,
        startSec: 0,
        clipId: 'clip-outro',
        clipOffsetSec: 0.15,
      },
    ]
    expect(filmBoard(view, cut).voices[0]?.start).toBe(4.8)
    graph.timeline.audioTracks = []
    expect(filmBoard(view, cut).voices).toEqual([])
    graph.timeline.clipMode = 'manual'
    expect(filmBoard(view, cut).frames).toEqual([])
  })

  test('ambiguous branches require a selection; the chosen branch never borrows another render', () => {
    const view = fixture()
    const graph = view.workflow!
    graph.nodes.push(node('second', 'compose_cut'))
    expect(previewBranch(view).cut).toBeUndefined()
    graph.nodes[0]!.activeTakeId = 'film'
    view.takes.push(take('film', 'cut', 'final', 9650))
    const choice = vi.fn()
    const open = vi.fn()
    render(
      <StudioFilmPreview auth={auth} view={view} onComposeChange={choice} onOpenTimeline={open} />,
    )
    expect(choice).toHaveBeenCalledWith('cut')
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'second' } })
    expect(choice).toHaveBeenCalledWith('second')
    expect(screen.queryByText('成片 v3')).not.toBeInTheDocument()
  })

  test('pausing on a final uses the frozen clip map, never current graph order or another version', async () => {
    const view = fixture()
    const cut = view.workflow!.nodes[0]!
    const film = take('film', 'cut', 'final', 9650)
    view.takes.push(film)
    cut.activeTakeId = film.id
    cut.outputData = {
      takeId: film.id,
      blobSha: film.blobSha,
      clipMap: [
        { clipId: 'first', nodeId: 'outro', startSec: 0, endSec: 5 },
        { clipId: 'second', nodeId: 'intro', startSec: 4.65, endSec: 9.65 },
      ],
    }
    const draft = vi.fn()
    render(<StudioFilmPreview auth={auth} view={view} onAskDirector={draft} />)
    const video = (await screen.findByLabelText('成片 v3')) as HTMLVideoElement
    video.currentTime = 6.3
    fireEvent.click(button(/在这里提意见/))
    expect(video.pause).toHaveBeenCalled()
    expect(draft.mock.calls[0]![0]).toMatchObject({
      nodeId: 'intro',
      prompt: expect.stringContaining('00:06.3'),
    })
    const seam = previewDraft({ view, cut, film, spans: filmSpans(cut, film), time: 4.7 })
    expect(seam.nodeId).toBeUndefined()
    expect(seam.prompt).toContain('接缝')
    expect(filmSpans(cut, { ...film, id: 'other' })).toEqual([])
    expect(filmSpans(cut, { ...film, blobSha: 'other' })).toEqual([])
  })

  test('switching sources clears the target side, unknown versions only get a timecode', async () => {
    const view = fixture()
    const cut = view.workflow!.nodes[0]!
    const film = take('v3', 'cut', 'final', 9650)
    view.takes.push(film)
    cut.activeTakeId = film.id
    cut.outputData = {
      takeId: film.id,
      blobSha: film.blobSha,
      revisionId: 'revision-3',
      clipMap: [
        { clipId: 'clip-intro', nodeId: 'intro', startSec: 0, endSec: 5 },
        { clipId: 'clip-outro', nodeId: 'outro', startSec: 4.65, endSec: 9.65 },
      ],
    }
    const draft = vi.fn()
    const { rerender } = render(<StudioFilmPreview auth={auth} view={view} onAskDirector={draft} />)
    const video = (await screen.findByLabelText('成片 v3')) as HTMLVideoElement
    video.currentTime = 4.7
    fireEvent.seeked(video)
    fireEvent.change(screen.getByRole('combobox', { name: '接缝修改范围' }), {
      target: { value: '2' },
    })
    fireEvent.click(button(/在这里提意见/))
    expect(draft.mock.calls[0]![0]).toMatchObject({
      nodeId: 'outro',
      prompt: expect.stringContaining('revision-3'),
    })
    expect(draft.mock.calls[0]![0].prompt).toContain('另一侧保持不变')
    fireEvent.click(button(/分镜预演/))
    fireEvent.change(screen.getByRole('slider'), { target: { value: '4.7' } })
    fireEvent.click(button(/在这里提意见/))
    expect(draft.mock.calls[1]![0].nodeId).toBeUndefined()
    expect(draft.mock.calls[1]![0].prompt).not.toContain('revision-3')
    const newer = { ...take('v4', 'cut', 'final', 9650), version: 4 }
    const next = {
      ...view,
      takes: [newer, film],
      workflow: {
        ...view.workflow!,
        nodes: [{ ...cut, activeTakeId: newer.id }, ...view.workflow!.nodes.slice(1)],
      },
    }
    rerender(<StudioFilmPreview auth={auth} view={next} onAskDirector={draft} />)
    fireEvent.click(button(/成片 v4/))
    const nextVideo = (await screen.findByLabelText('成片 v4')) as HTMLVideoElement
    nextVideo.currentTime = 4.7
    fireEvent.click(button(/在这里提意见/))
    expect(draft.mock.calls[2]![0].nodeId).toBeUndefined()
    expect(draft.mock.calls[2]![0].prompt).toContain('没有可核实的分镜')
    expect(draft.mock.calls[2]![0].prompt).not.toContain('revision-3')
  })

  test('small layouts keep the scene strip scrollable, compact controls wrap, and silence needs no ticket', () => {
    const view = fixture()
    view.workflow!.timeline.audioMode = 'manual'
    view.workflow!.nodes[1]!.label = '宽'.repeat(120)
    view.project.aspect = '9:16'
    const { container } = render(
      <div style={{ width: 320 }}>
        <StudioFilmPreview auth={auth} view={view} onAskDirector={vi.fn()} />
      </div>,
    )
    expect(screen.getByText('分镜占位')).toBeVisible()
    expect(button(/在这里提意见/).parentElement).toHaveClass('flex-wrap')
    expect(button(/预演第 1 镜/).parentElement).toHaveClass('overflow-x-auto')
    expect(screen.getByRole('slider')).toHaveClass('min-w-0')
    expect(container.querySelector('audio')).toBeNull()
    expect(screen.queryByLabelText('静音旁白')).toBeNull()
    expect(calls).not.toHaveBeenCalled()
  })
})

function savedFilm() {
  const view = fixture()
  const graph = view.workflow!
  const cut = graph.nodes[0]!
  cut.config = { transition: 'auto' }
  view.project.status = 'done'
  view.takes.push(take('source', 'intro', 'shot_video', 5000))
  graph.timeline = {
    composeNodeId: cut.id,
    revisionId: 'base',
    clipMode: 'manual',
    audioMode: 'manual',
    clips: ['one', 'two', 'three'].map((id) => ({
      id,
      nodeId: 'intro',
      takeId: 'source',
      label: id,
      transition: 'cut' as const,
      inSec: 0,
      outSec: 5,
      durationSec: 5,
    })),
    audioTracks: [
      {
        id: 'line',
        kind: 'voice',
        label: '旁白',
        clipId: 'two',
        startSec: 5,
        clipOffsetSec: 0.1,
        durationSec: 1,
        gain: 1,
      },
    ],
    subtitles: 'srt',
    resolution: 'vertical',
    keepVideoAudio: false,
    clipAudioGainDb: -12,
  }
  return { view, graph, cut }
}

describe('T20 scoped trim', () => {
  test('the third instance is previewed from its pinned media before explicit adoption and undo', async () => {
    const { view, graph } = savedFilm()
    const previous = graph.timeline
    const apply = vi.fn(async (patch: WorkflowGraphPatch) => {
      graph.timeline = {
        ...(patch.timeline ?? previous),
        revisionId: patch.timeline ? 'adopted' : 'reverted',
      }
      return { timeline: graph.timeline }
    })
    const draft = vi.fn()
    render(<StudioFilmPreview auth={auth} view={view} onPatchCut={apply} onAskDirector={draft} />)
    fireEvent.change(screen.getByRole('slider'), { target: { value: '13' } })
    // 等模拟素材票据及 URL 切换后的播放状态重置完成，不能把 video 首次挂载当成播放就绪。
    await act(async () => {
      fireEvent.click(button(/试剪此镜/))
    })
    expect(screen.getByText('第 3 镜 · 试剪')).toBeVisible()
    expect(button(/采纳试剪/)).toBeDisabled()
    expect(apply).not.toHaveBeenCalled()
    const sample = screen.getByLabelText('局部素材预览') as HTMLVideoElement
    expect(sample.src).toContain('/t/sourceSha')
    Object.defineProperty(sample, 'duration', { configurable: true, value: 5 })
    fireEvent.loadedMetadata(sample)
    fireEvent.click(button(/看试剪/))
    expect(button(/暂停试剪/)).toBeEnabled()
    expect(button(/采纳试剪/)).toBeDisabled()
    sample.currentTime = 1
    fireEvent.timeUpdate(sample)
    expect(button(/采纳试剪/)).toBeEnabled()
    fireEvent.click(button(/裁掉前段/))
    expect(button(/采纳试剪/)).toBeDisabled()
    fireEvent.click(button(/看试剪/))
    expect(sample.currentTime).toBe(3)
    sample.currentTime = 3.8
    fireEvent.timeUpdate(sample)
    expect(button(/采纳试剪/)).toBeEnabled()
    expect(apply).not.toHaveBeenCalled()
    fireEvent.click(button(/采纳试剪/))
    const undo = await screen.findByRole('button', { name: '撤回试剪' })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(apply.mock.calls[0]![0]).toMatchObject({
      expectedRevisionId: 'base',
      expectedNodeIds: graph.nodes.map((n) => n.id),
      timeline: {
        composeNodeId: 'cut',
        editedBy: 'user',
        subtitles: 'srt',
        resolution: 'vertical',
        keepVideoAudio: false,
        clipAudioGainDb: -12,
      },
    })
    expect(graph.timeline.clips).toEqual([
      previous.clips[0],
      previous.clips[1],
      { ...previous.clips[2], inSec: 3 },
    ])
    expect(previous.clips[2]?.inSec).toBe(0)
    expect(graph.timeline.audioTracks).toEqual(previous.audioTracks)
    expect(draft).not.toHaveBeenCalled()
    fireEvent.click(undo)
    await waitFor(() => expect(screen.getByText('已恢复试剪前的剪辑。')).toBeVisible())
    expect(apply.mock.calls[1]![0]).toEqual({
      restoreRevisionId: 'base',
      expectedRevisionId: 'adopted',
    })
  })

  test('seams require an explicit side; locks, wrong versions, clipped speech and changing other fades are rejected', () => {
    const { view, graph, cut } = savedFilm()
    graph.timeline.clips[2]!.transition = 'fade'
    const spans = filmBoard(view, cut).frames
    const trim = (time: number, side?: number, film?: StudioTake) =>
      planClipTrial(view, cut, film, spans, time, side)
    expect(trim(9.85)).toMatch(/接缝/)
    expect(trim(9.85, 3)).toMatchObject({ number: 3, options: { head: { start: 0.2 } } })
    expect(trim(9.85, 2)).toMatchObject({ number: 2, options: { tail: { end: 4.85 } } })
    expect(trim(10.2, 3)).not.toHaveProperty('options.tail')
    view.project.settings.filmPlan = { locks: ['ending'] }
    expect(trim(12)).toMatch(/锁定/)
    view.project.settings.filmPlan = { strictDuration: true }
    expect(trim(2)).toMatch(/锁定/)
    view.project.settings.filmPlan = {}
    const film = take('f', cut.id, 'final', 14650)
    cut.activeTakeId = film.id
    cut.outputData = { revisionId: 'old', takeId: 'f', blobSha: film.blobSha }
    expect(trim(12, 3, film)).toMatch(/当前剪辑/)
    graph.timeline.audioTracks[0] = {
      ...graph.timeline.audioTracks[0]!,
      clipId: 'three',
      durationSec: 4.4,
    }
    expect(trim(12)).toMatch(/音轨/)
  })

  test('a new revision while previewing invalidates the unaccepted proposal without writing', async () => {
    const { view, graph } = savedFilm()
    const apply = vi.fn()
    const { rerender } = render(<StudioFilmPreview auth={auth} view={view} onPatchCut={apply} />)
    fireEvent.change(screen.getByRole('slider'), { target: { value: '12' } })
    fireEvent.click(button(/试剪此镜/))
    expect(button(/采纳试剪/)).toBeDisabled()
    const changed = {
      ...view,
      workflow: { ...graph, timeline: { ...graph.timeline, revisionId: 'new' } },
    }
    rerender(<StudioFilmPreview auth={auth} view={changed} onPatchCut={apply} />)
    await waitFor(() => expect(screen.queryByText('采纳试剪')).toBeNull())
    expect(apply).not.toHaveBeenCalled()
  })

  test('branch identity follows the selected revision, CAS follows the head', () => {
    const { view, graph, cut } = savedFilm()
    graph.branchTimelines = { cut: graph.timeline }
    graph.timeline = { ...graph.timeline, composeNodeId: 'other', revisionId: 'head' }
    const spans = filmBoard(view, cut).frames
    expect(planClipTrial(view, cut, undefined, spans, 13)).toMatchObject({
      head: 'head',
      prior: 'base',
    })
    expect(previewDraft({ view, cut, spans, time: 13 }).prompt).toContain('剪辑版本 base')
  })

  test('turning off previews keeps the film and edit routes without a board ticket or trim action', async () => {
    const { view, cut } = savedFilm()
    const open = vi.fn()
    const props = {
      auth,
      view,
      onAskDirector: vi.fn(),
      onPatchCut: vi.fn(),
      onOpenTimeline: open,
      previewEnabled: false,
    }
    const { rerender } = render(<StudioFilmPreview {...props} />)
    expect(screen.getByText(/还没有可播放/)).toBeVisible()
    fireEvent.click(button(/^精剪$/))
    expect(open).toHaveBeenCalledWith(cut.id)
    expect(calls).not.toHaveBeenCalled()
    cut.activeTakeId = 'film'
    view.takes.push(take('film', 'cut', 'final', 15000))
    rerender(<StudioFilmPreview {...props} />)
    expect(await screen.findByLabelText('成片 v3')).toBeVisible()
    expect(screen.queryByText('分镜预演')).toBeNull()
    expect(screen.queryByText('在这里提意见')).toBeNull()
    expect(screen.queryByText('试剪此镜')).toBeNull()
    expect(calls.mock.calls.map((c) => c[1])).toEqual(['filmSha'])
  })
})

function deliveryFixture() {
  const { view, cut, graph } = savedFilm()
  const film = take('render', cut.id, 'final', 15000)
  film.final = {
    revisionId: 'base',
    srtSha: 'subs',
    variant: null,
    variantKey: null,
    credits: null,
  }
  cut.status = 'succeeded'
  cut.activeTakeId = film.id
  view.takes.push(film)
  const receipt = {
    takeId: film.id,
    composeNodeId: cut.id,
    revisionId: 'base',
    blobSha: film.blobSha!,
    version: film.version,
    srtSha: 'subs',
  }
  cut.outputData = { ...receipt }
  return { view, cut, graph, film, receipt }
}

describe('OCV5-1764 project final delivery', () => {
  test('pins only the viewed branch revision once, with no edit, run or export', async () => {
    const { view, graph, receipt } = deliveryFixture()
    graph.branchTimelines = { cut: graph.timeline }
    graph.timeline = { ...graph.timeline, composeNodeId: 'other', revisionId: 'other-head' }
    const patch = vi.fn(async () => ({ timeline: graph.timeline, finalDelivery: receipt }))
    render(<StudioFilmPreview auth={auth} view={view} onPatchCut={patch} />)
    await screen.findByLabelText('成片 v3')
    fireEvent.click(button(/分镜预演/))
    expect(screen.queryByRole('button', { name: '设为定稿' })).toBeNull()
    fireEvent.click(button(/成片 v3/))
    const pin = button(/^设为定稿$/)
    fireEvent.click(pin)
    fireEvent.click(pin)
    expect(patch).toHaveBeenCalledTimes(1)
    expect(patch).toHaveBeenCalledWith({
      finalDelivery: {
        composeNodeId: 'cut',
        takeId: 'render',
        revisionId: 'base',
        previousTakeId: null,
      },
    })
    expect(await screen.findByRole('link', { name: '下载定稿原片' })).toHaveAttribute(
      'href',
      '/t/renderSha',
    )
    expect(await screen.findByRole('link', { name: '下载定稿字幕' })).toHaveAttribute(
      'href',
      '/t/subs',
    )
    expect(screen.queryByRole('button', { name: '设为定稿' })).toBeNull()
  })

  test('the pinned preview is a separate download and never stands in for the master', async () => {
    const { view, receipt } = deliveryFixture()
    view.project.settings.finalDelivery = { ...receipt, previewSha: 'previewSha' }
    render(<StudioFilmPreview auth={auth} view={view} />)
    expect(await screen.findByRole('link', { name: '下载定稿预览版' })).toHaveAttribute('href', '/t/previewSha')
    expect(screen.getByRole('link', { name: '下载定稿原片' })).toHaveAttribute('href', '/t/renderSha')
  })

  test('keeps earlier downloads separate from the viewed film and requires replacement confirmation', async () => {
    const { view, graph, receipt } = deliveryFixture()
    view.project.settings.finalDelivery = {
      ...receipt,
      composeNodeId: 'missing-branch',
      takeId: 'old',
      version: 2,
      blobSha: 'old-film',
      srtSha: undefined,
    }
    const patch = vi.fn(async () => ({ timeline: graph.timeline, finalDelivery: receipt }))
    render(<StudioFilmPreview auth={auth} view={view} onPatchCut={patch} />)
    expect(await screen.findByRole('link', { name: '下载定稿原片' })).toHaveAttribute(
      'href',
      '/t/old-film',
    )
    expect(screen.queryByRole('link', { name: '下载定稿字幕' })).toBeNull()
    expect(await screen.findByLabelText('成片 v3')).toHaveAttribute('src', '/t/renderSha')
    expect(screen.getByText('与当前成片不同')).toBeVisible()
    fireEvent.click(button(/^设为定稿$/))
    expect(await screen.findByRole('dialog', { name: '更换项目定稿？' })).toBeVisible()
    fireEvent.click(button(/^取消$/))
    await waitFor(() => expect(button(/^设为定稿$/)).toBeEnabled())
    expect(patch).not.toHaveBeenCalled()
    fireEvent.click(button(/^设为定稿$/))
    fireEvent.click(button(/^更换定稿$/))
    await waitFor(() =>
      expect(patch).toHaveBeenCalledWith({
        finalDelivery: {
          composeNodeId: 'cut',
          takeId: 'render',
          revisionId: 'base',
          previousTakeId: 'old',
        },
      }),
    )
    expect(await screen.findByRole('link', { name: '下载定稿字幕' })).toHaveAttribute(
      'href',
      '/t/subs',
    )
    expect(screen.getByRole('link', { name: '下载定稿原片' })).toHaveAttribute(
      'href',
      '/t/renderSha',
    )
  })

  test('no offer for archived, stale, unselected, running or different-revision outputs', async () => {
    const patch = vi.fn()
    const unready = (key: string) => {
      const { view, cut, graph, film } = deliveryFixture()
      if (key === 'detached') film.final!.detached = true
      if (key === 'stale') cut.stale = true
      if (key === 'unselected') cut.activeTakeId = null
      if (key === 'running') cut.status = 'running'
      if (key === 'mismatch') film.final!.revisionId = 'older'
      if (key === 'unsaved') graph.timeline.revisionId = undefined
      if (key === 'unscoped') graph.timeline.composeNodeId = undefined
      if (key === 'wrong-srt') cut.outputData!.srtSha = 'stale-subs'
      if (key === 'wrong-file') cut.outputData!.blobSha = 'other-sha'
      return <StudioFilmPreview key={key} auth={auth} view={view} onPatchCut={patch} />
    }
    const { rerender } = render(unready('detached'))
    expect(screen.queryByRole('button', { name: '设为定稿' })).toBeNull()
    expect(screen.queryByRole('button', { name: /成片 v3/ })).toBeNull()
    for (const key of [
      'stale',
      'unselected',
      'running',
      'mismatch',
      'unsaved',
      'unscoped',
      'wrong-srt',
      'wrong-file',
    ]) {
      rerender(unready(key))
      expect(await screen.findByLabelText('成片 v3')).toBeVisible()
      expect(screen.queryByRole('button', { name: '设为定稿' })).toBeNull()
    }
    expect(patch).not.toHaveBeenCalled()
  })

  test('rejects mismatched receipts and does not replay a conflicting patch', async () => {
    const { view, graph, receipt } = deliveryFixture()
    const patch = vi
      .fn()
      .mockResolvedValueOnce({
        timeline: graph.timeline,
        finalDelivery: { ...receipt, blobSha: 'wrong-file' },
      })
      .mockRejectedValueOnce({ status: 409 })
    render(<StudioFilmPreview auth={auth} view={view} onPatchCut={patch} />)
    fireEvent.click(button(/^设为定稿$/))
    expect(await screen.findByRole('alert')).toHaveTextContent('未能确认定稿结果')
    fireEvent.click(button(/^设为定稿$/))
    expect(await screen.findByRole('alert')).toHaveTextContent('定稿或剪辑版本已变化')
    expect(screen.queryByRole('link', { name: '下载定稿原片' })).toBeNull()
    expect(patch).toHaveBeenCalledTimes(2)
    expect(calls.mock.calls.map((c) => c[1])).not.toContain('wrong-file')
  })

  test('a project switch drops a late response; stored downloads need neither current takes nor write access', async () => {
    const { view, graph, receipt } = deliveryFixture()
    let finish!: () => void
    const patch = vi.fn(
      () =>
        new Promise<{ timeline: typeof graph.timeline; finalDelivery: typeof receipt }>(
          (resolve) => {
            finish = () => resolve({ timeline: graph.timeline, finalDelivery: receipt })
          },
        ),
    )
    const { rerender } = render(<StudioFilmPreview auth={auth} view={view} onPatchCut={patch} />)
    fireEvent.click(button(/^设为定稿$/))
    const next = fixture()
    next.project.id = 'second'
    next.project.settings.finalDelivery = {
      ...receipt,
      takeId: 'older',
      blobSha: 'second-film',
      srtSha: 'second-srt',
    }
    rerender(<StudioFilmPreview auth={auth} view={next} previewEnabled={false} />)
    await act(async () => finish())
    expect(await screen.findByRole('link', { name: '下载定稿原片' })).toHaveAttribute(
      'href',
      '/t/second-film',
    )
    expect(await screen.findByRole('link', { name: '下载定稿字幕' })).toHaveAttribute(
      'href',
      '/t/second-srt',
    )
    expect(screen.queryByRole('button', { name: '设为定稿' })).toBeNull()
  })
})
