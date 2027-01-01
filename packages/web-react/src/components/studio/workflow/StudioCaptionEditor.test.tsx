import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createMemoryAuthSession } from '../../../lib/authSession'
import type { StudioProjectView, StudioTake } from '../../../lib/studio/types'
import type { WorkflowNode, WorkflowTimeline } from '../../../lib/studio/workflowTypes'
import { captionIssue, captionsForCut } from './StudioCaptionEditor'
import { StudioTimelineEditor } from './StudioTimelineEditor'

vi.mock('../../../hooks/useBlobUrl', () => ({
  useBlobUrl: (_: unknown, sha?: string) => sha || null,
}))
afterEach(cleanup)

const first = { startSec: 0.25, endSec: 1.75, text: '第一句' }
const second = { startSec: 2, endSec: 3.8, text: '第二句' }

function scene(saved?: WorkflowTimeline) {
  const timeline: WorkflowTimeline = saved ?? {
    revisionId: 'r1',
    composeNodeId: 'cut',
    subtitles: 'burn',
    resolution: '1080p',
    audioTracks: [],
    clips: [{ id: 's1', label: '镜头', inSec: 0, outSec: 5, durationSec: 5 }],
  }
  const node: WorkflowNode = {
    id: 'cut',
    projectId: 'p',
    kind: 'compose_cut',
    label: '成片',
    position: { x: 0, y: 0 },
    status: 'succeeded',
    stale: false,
    activeTakeId: 'f1',
    config: {},
    outputData: { takeId: 'f1', blobSha: 'video', revisionId: 'r1', cues: [first, second] },
    lastError: null,
    progress: 100,
    progressLabel: '',
    groupId: null,
    createdAt: '',
    updatedAt: '',
  }
  const take: StudioTake = {
    id: 'f1',
    ownerKind: 'final',
    ownerId: 'cut',
    version: 1,
    provider: 'compose',
    model: 'ffmpeg',
    op: 'compose',
    status: 'succeeded',
    errorCode: null,
    costCredits: '0',
    qa: null,
    blobSha: 'video',
    createdAt: '',
    finishedAt: null,
  }
  const view: StudioProjectView = {
    project: {
      id: 'p',
      title: '片名',
      brief: '',
      status: 'draft',
      autonomy: 'confirm',
      aspect: '16:9',
      fps: 24,
      targetSec: 5,
      budgetCredits: '0',
      spentCredits: '0',
      reservedCredits: '0',
      settings: {},
      rev: 1,
      createdAt: '',
      updatedAt: '',
    },
    shots: [],
    lines: [],
    assets: [],
    events: [],
    takes: [take],
    workflow: { timeline, nodes: [node], edges: [], directorTurns: [] },
  }
  return {
    auth: createMemoryAuthSession(() => {}, 'token'),
    view,
    nodes: [node],
    edges: [],
    timeline,
    onSaveTimeline: vi.fn(async (next: WorkflowTimeline) => ({ ...next, revisionId: 'r2' })),
    onExportCompose: vi.fn(),
    onBackToCanvas: vi.fn(),
  }
}

const btn = (name: string | RegExp) => screen.getByRole('button', { name })
const change = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } })

describe('时间轴字幕精修', () => {
  test('显示对齐轨的说话人，修改对白后保留标签且不把角色名写进字幕正文', async () => {
    const props = scene()
    props.timeline.captionTrack = {
      cues: [
        { ...first, speaker: '女儿' },
        { ...second, speaker: '父亲' },
      ],
    }
    render(<StudioTimelineEditor {...props} />)
    expect(screen.getByRole('option', { name: /女儿：第一句/ })).toBeInTheDocument()
    change('字幕文字', '爸？')
    fireEvent.click(btn('保存剪辑'))
    await screen.findByText('已保存')
    expect(props.onSaveTimeline.mock.calls[0]![0].captionTrack?.cues[0]).toEqual({
      ...first,
      speaker: '女儿',
      text: '爸？',
    })
  })

  test('复制本版的成片秒数，修改文字、样式，存后重开及不带字幕导出仍保留手工轨', async () => {
    const props = scene()
    const ui = render(<StudioTimelineEditor {...props} />)
    fireEvent.click(btn(/复制成片字幕/))
    expect(screen.getByLabelText('字幕开始时间')).toHaveValue(first.startSec)
    fireEvent.click(btn('定位'))
    expect(screen.getByLabelText('时间轴播放进度')).toHaveAttribute('aria-valuenow', '0.25')
    change('字幕文字', '改好的一句')
    change('字幕开始时间', '0.12')
    change('字幕结束时间', '1.8')
    change('字幕字号', '5.5')
    change('字幕位置', 'top')
    change('字幕描边', '0')
    fireEvent.click(btn('下一条字幕'))
    expect(screen.getByLabelText('字幕文字')).toHaveValue('第二句')
    fireEvent.click(btn('删除这条字幕'))
    fireEvent.click(btn('保存剪辑'))
    await screen.findByText('已保存')
    const saved = props.onSaveTimeline.mock.calls[0]![0]
    expect(saved.captionTrack).toEqual({
      cues: [{ startSec: 0.12, endSec: 1.8, text: '改好的一句' }],
      style: { sizePct: 5.5, position: 'top', outline: 0 },
    })
    expect(props.nodes[0]!.outputData?.cues).toEqual([first, second])
    ui.unmount()
    const reopened = scene({ ...saved, revisionId: 'r2' })
    render(<StudioTimelineEditor {...reopened} />)
    expect(screen.getByLabelText('字幕文字')).toHaveValue('改好的一句')
    expect(screen.getByLabelText('字幕位置')).toHaveValue('top')
    fireEvent.click(btn('无字幕'))
    fireEvent.click(btn('合成导出成片'))
    await screen.findByText('已保存')
    expect(reopened.onExportCompose.mock.calls[0]![1]).toMatchObject({
      revisionId: 'r2',
      subtitles: 'none',
      captionTrack: saved.captionTrack,
    })
    fireEvent.click(btn('还原自动字幕'))
    expect(screen.getByText('跟随自动字幕')).toBeVisible()
    fireEvent.click(btn('保存剪辑'))
    await screen.findByText('已保存')
    expect(reopened.onSaveTimeline.mock.calls[0]![0]).not.toHaveProperty('captionTrack')
  })

  test('拒绝串用其他版本、过期或不完整的成片字幕；不从任意字幕节点兜底', () => {
    const { nodes, view, timeline } = scene()
    const cut = nodes[0]!
    const film = view.takes[0]!
    for (const other of [
      { activeTakeId: 'f2' },
      { stale: true },
      ...[
        { takeId: 'f2' },
        { blobSha: 'v2' },
        { revisionId: 'r2' },
        { revisionId: undefined },
        { cues: [first, null] },
      ].map((patch) => ({ outputData: { ...cut.outputData, ...patch } })),
    ])
      expect(captionsForCut({ ...cut, ...other }, film, timeline)).toBeUndefined()
    expect(captionsForCut(cut, { ...film, ownerId: 'other' }, timeline)).toBeUndefined()
    const props = scene()
    props.nodes[0]!.stale = true
    props.nodes.push({ ...cut, id: 'stt', kind: 'proc_stt' })
    render(<StudioTimelineEditor {...props} />)
    expect(screen.queryByText(/复制成片字幕/)).toBeNull()
  })

  test('从旧分支复制本分支字幕，用项目头提交；只读期间不丢草稿', async () => {
    const props = scene()
    const branch = { ...props.timeline }
    props.timeline.composeNodeId = 'other'
    props.timeline.revisionId = 'new'
    props.timeline.captionTrack = { cues: [{ ...first, text: '另一版' }] }
    props.view.workflow!.branchTimelines = { cut: branch }
    props.nodes.push({ ...props.nodes[0]!, id: 'other' })
    const view = render(<StudioTimelineEditor {...props} preferredComposeId="cut" />)
    fireEvent.click(btn(/复制成片字幕/))
    expect(screen.getByLabelText('字幕文字')).toHaveValue('第一句')
    change('字幕文字', '仅本分支')
    view.rerender(
      <StudioTimelineEditor {...props} preferredComposeId="cut" revisionsEnabled={false} />,
    )
    expect(screen.getByLabelText('字幕文字')).toBeDisabled()
    expect(btn('还原自动字幕')).toBeDisabled()
    view.rerender(<StudioTimelineEditor {...props} preferredComposeId="cut" />)
    fireEvent.click(btn('保存剪辑'))
    await screen.findByText('已保存')
    expect(props.onSaveTimeline.mock.calls[0]![0]).toMatchObject({
      revisionId: 'new',
      composeNodeId: 'cut',
      captionTrack: { cues: [{ ...first, text: '仅本分支' }, second] },
    })
  })

  test('恢复历史剪辑时只还原选中版本的手工轨，下一次保存保留新版本号', async () => {
    const props = scene()
    props.view.workflow!.cutHistory = [
      { revisionId: 'r0', composeNodeId: 'cut', createdAt: '2026-12-20T00:00:00Z', label: '初版' },
    ]
    const oldTrack = { cues: [second], style: { outline: 2.5 } }
    render(
      <StudioTimelineEditor
        {...props}
        onRestoreRevision={async () => ({
          ...props.timeline,
          revisionId: 'restored',
          captionTrack: oldTrack,
        })}
      />,
    )
    change('恢复历史剪辑', 'r0')
    fireEvent.click(btn('恢复剪辑'))
    expect(await screen.findByLabelText('字幕文字')).toHaveValue(second.text)
    expect(screen.getByLabelText('字幕描边')).toHaveValue(2.5)
    fireEvent.click(btn('保存剪辑'))
    expect(props.onSaveTimeline.mock.calls[0]![0]).toMatchObject({
      revisionId: 'restored',
      captionTrack: oldTrack,
    })
    await screen.findByText('已保存')
  })

  test('手动录入：空文本、时间重叠、样式越界禁止保存和导出；超片尾仅阻止带字幕导出', () => {
    const props = scene()
    const ui = render(<StudioTimelineEditor {...props} />)
    fireEvent.click(btn('新增字幕'))
    expect(btn('保存剪辑')).toBeDisabled()
    change('字幕文字', '正文')
    fireEvent.click(btn('新增字幕'))
    change('字幕文字', '续句')
    change('字幕开始时间', '1.9')
    expect(screen.getByRole('alert')).toHaveTextContent('重叠')
    expect(btn('保存剪辑')).toBeDisabled()
    expect(btn('合成导出成片')).toBeDisabled()
    fireEvent.click(btn('返回画布'))
    expect(btn('保存并返回')).toBeDisabled()
    fireEvent.click(btn('继续编辑'))
    change('字幕开始时间', '2')
    change('字幕字号', '2')
    expect(btn('保存剪辑')).toBeDisabled()
    change('字幕字号', '8')
    change('字幕描边', '6.5')
    expect(btn('保存剪辑')).toBeDisabled()
    change('字幕描边', '3.5')
    change('字幕结束时间', '5.06')
    expect(screen.getByRole('alert')).toHaveTextContent('超出片尾')
    expect(btn('保存剪辑')).toBeEnabled()
    expect(btn('合成导出成片')).toBeDisabled()
    fireEvent.click(btn('无字幕'))
    expect(btn('合成导出成片')).toBeEnabled()
    ui.unmount()
  })

  test('多行 SRT 可粘贴导入，错误输入不会留下半条轨道', async () => {
    const props = scene()
    render(<StudioTimelineEditor {...props} />)
    fireEvent.click(btn('粘贴 SRT'))
    const line = '1\r\n00:00:00,050 --> 00:00:01,200\r\n上行\r\n下行\r\n\r\n'
    change('SRT 字幕内容', `${line}2\n时间错了\n第二句`)
    fireEvent.click(btn('导入字幕'))
    expect(screen.getByRole('alert')).toHaveTextContent('第 2 条 SRT 格式有误')
    expect(screen.queryByText('未保存')).toBeNull()
    change('SRT 字幕内容', `${line}2\n00:00:02,000 --> 00:00:03,800\n第二句`)
    fireEvent.click(btn('导入字幕'))
    fireEvent.click(btn('独立字幕文件 (.srt)'))
    fireEvent.click(btn('合成导出成片'))
    await screen.findByText('已保存')
    expect(props.onExportCompose.mock.calls[0]![1]).toMatchObject({
      subtitles: 'srt',
      captionTrack: { cues: [{ startSec: 0.05, endSec: 1.2, text: '上行\n下行' }, second] },
    })
  })

  test('按 Unicode 字符及成片绝对时间校验上限，不截断', () => {
    const cues = Array.from({ length: 400 }, (_, i) => ({
      startSec: i * 1.5,
      endSec: (i + 1) * 1.5,
      text: '🙂'.repeat(200),
    }))
    expect(captionIssue({ cues })).toBeUndefined()
    expect(captionIssue({ cues: [...cues, first] })).toBeDefined()
    for (const patch of [
      { startSec: -0.1 },
      { startSec: Number.NaN },
      { endSec: 600.1 },
      { endSec: first.startSec },
      { endSec: first.startSec + 0.001 },
      { text: '前\0后' },
      { text: '  ' },
      { text: '🙂'.repeat(201) },
    ])
      expect(captionIssue({ cues: [{ ...first, ...patch }] }), JSON.stringify(patch)).toBeDefined()
  })
})
