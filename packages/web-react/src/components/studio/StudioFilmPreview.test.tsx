import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { __resetBlobTickets } from '../../hooks/useBlobUrl'
import { createMemoryAuthSession } from '../../lib/authSession'
import { filmBoard, filmSpans, previewBranch, previewDraft } from '../../lib/studio/filmPreview'
import type { StudioProjectView, StudioTake } from '../../lib/studio/types'
import type { WorkflowNode } from '../../lib/studio/workflowTypes'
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
