import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import type { StudioContainerChatHandle } from '../../hooks/useStudioContainerChat'
import type { UseChatSocket } from '../../hooks/useChatSocket'
import { type Agent, DEFAULT_AGENT } from '../../lib/agents'
import { createMemoryAuthSession } from '../../lib/authSession'
import type { MediaRef } from '../../lib/chat/frames'
import {
  buildStudioCanvasContextPrefix,
  defaultStudioSessionId,
  mintStudioDirectorSessionId,
  pickStudioContainerAgent,
  pickStudioContainerModel,
  resolveDirectorEngineMode,
  resolveStudioDirectorSessionId,
} from '../../lib/studio/containerContext'
import type { StudioIuiActions } from '../../lib/studio/iuiContext'
import type { StudioProject, StudioProjectView } from '../../lib/studio/types'
import type { WorkflowNode } from '../../lib/studio/workflowTypes'
import type { PublicModel } from '../../lib/types'
import {
  StudioContainerDirector,
  createStudioAttachmentDraft,
  type StudioContainerDirectorProps,
} from './StudioContainerDirector'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function makeProject(overrides: Partial<StudioProject> = {}): StudioProject {
  return {
    id: '550e8400-e29b-41d4-a716-446655440000',
    title: '海边短片',
    brief: '拍一段海边日落短片',
    status: 'running',
    autonomy: 'confirm',
    aspect: '16:9',
    fps: 24,
    targetSec: 30,
    budgetCredits: '500',
    spentCredits: '10',
    reservedCredits: '0',
    settings: {},
    rev: 2,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

function makeNode(id: string, overrides: Partial<WorkflowNode> = {}): WorkflowNode {
  return {
    id,
    projectId: '550e8400-e29b-41d4-a716-446655440000',
    kind: 'gen_video',
    label: `镜头 ${id}`,
    position: { x: 0, y: 0 },
    config: {},
    status: 'succeeded',
    stale: false,
    activeTakeId: `take_${id}`,
    outputData: null,
    lastError: null,
    progress: 100,
    progressLabel: '',
    groupId: null,
    createdAt: '',
    updatedAt: '',
    ...overrides,
  }
}

const STUDIO_AGENTS: Agent[] = [
  {
    id: 'studio-director',
    name: '媒体导演专家',
    description: '统筹分镜与画布编排',
    installed: true,
    ready: true,
  },
  {
    id: 'studio-editor',
    name: '媒体剪辑专家',
    description: '精细剪辑与音画同步',
    installed: true,
    ready: true,
  },
  DEFAULT_AGENT,
]

const SAMPLE_MODELS: PublicModel[] = [
  { id: 'codex-gpt-5.4', display_name: 'GPT-5.4 Codex', engine: 'codex' },
  { id: 'antigravity-gemini-3-pro', display_name: 'Gemini 3 Pro (Antigravity)', engine: 'antigravity' },
  { id: 'degraded-model', display_name: 'Degraded Model', degraded: true },
] as PublicModel[]

function makeMockChat(overrides: Partial<UseChatSocket> = {}): UseChatSocket {
  return {
    status: { cls: 'connected', label: '已连接' },
    provisioning: false,
    browserOnline: true,
    version: 1,
    getMessages: vi.fn(() => []),
    getSession: vi.fn(() => undefined),
    isSending: vi.fn(() => false),
    dispatchStatus: vi.fn(() => null),
    ensureSession: vi.fn(),
    ensureServerSession: vi.fn(async () => true),
    removeSession: vi.fn(),
    renameSession: vi.fn(),
    setSessionModel: vi.fn(),
    prepareModelSwitch: vi.fn(async () => ''),
    cancelPendingModelSwitches: vi.fn(),
    compactSession: vi.fn(async () => ({}) as never),
    switchAgent: vi.fn(),
    send: vi.fn(() => true),
    stop: vi.fn(),
    retryMessage: vi.fn(),
    continueInterruptedTurn: vi.fn(),
    editQueuedMessage: vi.fn(() => undefined),
    discardQueuedMessage: vi.fn(() => false),
    claimQueuedSteer: vi.fn(() => null),
    sendQueuedNow: vi.fn(),
    setActiveSession: vi.fn(),
    setGoalState: vi.fn(),
    getTransientNotice: vi.fn(() => null),
    respondPermission: vi.fn(),
    mergeServerHistory: vi.fn(),
    applyDurableLiveFrames: vi.fn(),
    runDurableLiveFrameHydration: vi.fn(async () => {}),
    hydrateDurableLiveFrameJournal: vi.fn(async () => {}),
    storedMaxSeq: vi.fn(() => 0),
    storedHistoryRevision: vi.fn(() => undefined),
    loadOlderHistory: vi.fn(async () => ({ ok: true, loaded: 0, hasMore: false })),
    loadOlderLiveUnits: vi.fn(async () => ({ ok: true, loaded: 0, hasMore: false })),
    fetchTapeRecordPayload: vi.fn(async () => null),
    peekTapeRecordPayload: vi.fn(() => null),
    fetchUserMessagePayload: vi.fn(async () => null),
    peekUserMessagePayload: vi.fn(() => null),
    removePersisted: vi.fn(),
    wipePersistence: vi.fn(async () => {}),
    sendRepoBind: vi.fn(),
    sendRepoUnbind: vi.fn(),
    retryConnectNow: vi.fn(() => false),
    ...overrides,
  }
}

function makeFixture(overrides: {
  containerChat?: Partial<StudioContainerChatHandle>
  props?: Partial<StudioContainerDirectorProps>
} = {}): StudioContainerDirectorProps {
  const project = makeProject()
  const nodes = [makeNode('n1', { label: '开场海岸' }), makeNode('n2', { label: '日落特写' })]
  const view: StudioProjectView = {
    project,
    shots: [],
    lines: [],
    assets: [],
    takes: [],
    events: [],
    workflow: {
      nodes,
      edges: [],
      timeline: { clips: [{ id: 'c1', label: 'c1', inSec: 0, outSec: 5, durationSec: 5 }], audioTracks: [], subtitles: 'burn', resolution: '1080p' },
      directorTurns: [],
    },
  }
  const auth = createMemoryAuthSession(vi.fn(), 'tok')
  const chat = makeMockChat()
  const studioIui: StudioIuiActions = {
    auth,
    projectId: project.id,
    view,
    nodes,
    edges: [],
    focusNode: vi.fn(),
    applyWorkflowPatch: vi.fn(async () => ({ nodeIds: [] })),
    updateNodeParams: vi.fn(async () => {}),
    runNodes: vi.fn(async () => {}),
    selectTake: vi.fn(async () => {}),
    expandStoryboardToWorkflow: vi.fn(async () => ({ nodeIds: [] })),
    bindAsset: vi.fn(async () => {}),
  }
  const containerChat: StudioContainerChatHandle = {
    sessionId: defaultStudioSessionId(project.id),
    gate: {
      phase: { kind: 'ready', status: { runtimeReady: true, ondemand: true } as never },
      ready: true,
      access: true,
      busy: false,
      check: vi.fn(),
      open: vi.fn(),
    },
    chat,
    sending: false,
    status: { cls: 'connected', label: '已连接' },
    provisioning: false,
    historyLoading: false,
    agents: STUDIO_AGENTS,
    activeAgent: STUDIO_AGENTS[0],
    models: SAMPLE_MODELS,
    activeModelId: 'codex-gpt-5.4',
    swarmMode: false,
    swarmSupported: false,
    sendMessage: vi.fn(async ({ text, nodes: allNodes, selectedNodes, timelineClipCount, media }) => {
      const prefix = buildStudioCanvasContextPrefix({ project, nodes: allNodes, selectedNodes, timelineClipCount })
      chat.send({
        sessId: defaultStudioSessionId(project.id),
        agentId: STUDIO_AGENTS[0].id,
        text: `${prefix}\n\n${text}`,
        displayText: text,
        ...(media ? { media } : {}),
        model: 'codex-gpt-5.4',
      })
      return true
    }),
    stop: vi.fn(),
    retryMessage: vi.fn(),
    respondPermission: vi.fn(),
    selectAgent: vi.fn(),
    selectModel: vi.fn(),
    toggleSwarm: vi.fn(),
    startNewSession: vi.fn(() => mintStudioDirectorSessionId()),
    uploadFile: vi.fn(async (file: File): Promise<MediaRef> => ({
      kind: file.type.startsWith('video/') ? 'video' : 'image',
      url: `/api/media/${file.name}`,
      mimeType: file.type || 'video/mp4',
      filename: file.name,
    })),
    ...overrides.containerChat,
  }
  return {
    view,
    nodes,
    selectedNodeIds: ['n1'],
    containerChat,
    studioIui,
    onSelectNodes: vi.fn(),
    onFocusNode: vi.fn(),
    onClose: vi.fn(),
    onSwitchToMaster: vi.fn(),
    legacyTurnCount: 3,
    onOpenChatSession: vi.fn(),
    focusSeq: 0,
    ...overrides.props,
  }
}

describe('containerContext pure functions', () => {
  test('defaultStudioSessionId, resolveStudioDirectorSessionId and mintStudioDirectorSessionId enforce ID contract', () => {
    const id = defaultStudioSessionId('550e8400-e29b-41d4-a716-446655440000')
    expect(id).toBe('studio_550e8400e29b41d4a716446655440000')
    expect(id).toHaveLength(39)
    expect(id).toMatch(/^[A-Za-z0-9_-]{8,50}$/)

    const projWithCustom = makeProject({ settings: { directorSessionId: 'studio_custom_999' } })
    expect(resolveStudioDirectorSessionId(projWithCustom)).toBe('studio_custom_999')

    const projWithInvalid = makeProject({ settings: { directorSessionId: 'bad id!' } })
    expect(resolveStudioDirectorSessionId(projWithInvalid)).toBe(id)

    const minted1 = mintStudioDirectorSessionId()
    const minted2 = mintStudioDirectorSessionId()
    expect(minted1).toMatch(/^studio_[A-Za-z0-9_-]{11,33}$/)
    expect(minted1.length).toBeGreaterThanOrEqual(18)
    expect(minted1.length).toBeLessThanOrEqual(40)
    expect(minted1).not.toBe(minted2)
  })

  test('resolveDirectorEngineMode routes ready/waking to container and unavailable/error/master to master', () => {
    expect(resolveDirectorEngineMode({ preferredMode: 'auto', containerEnabled: false, gateKind: 'ready' })).toBe('master')
    expect(resolveDirectorEngineMode({ preferredMode: 'master', containerEnabled: true, gateKind: 'ready' })).toBe('master')
    for (const kind of ['runtime-unavailable', 'unsubscribed', 'insufficient', 'error', 'idle'] as const) {
      expect(resolveDirectorEngineMode({ preferredMode: 'auto', containerEnabled: true, gateKind: kind })).toBe('master')
    }
    for (const kind of ['ready', 'dormant', 'provisioning', 'checking'] as const) {
      expect(resolveDirectorEngineMode({ preferredMode: 'auto', containerEnabled: true, gateKind: kind })).toBe('container')
    }
  })

  test('pickStudioContainerAgent prioritizes preferred -> studio-director -> main -> first -> DEFAULT_AGENT', () => {
    expect(pickStudioContainerAgent(STUDIO_AGENTS, 'studio-editor').id).toBe('studio-editor')
    expect(pickStudioContainerAgent(STUDIO_AGENTS, 'missing').id).toBe('studio-director')
    expect(pickStudioContainerAgent([DEFAULT_AGENT, STUDIO_AGENTS[1]]).id).toBe('main')
    expect(pickStudioContainerAgent([STUDIO_AGENTS[1]]).id).toBe('studio-editor')
    expect(pickStudioContainerAgent([]).id).toBe(DEFAULT_AGENT.id)
  })

  test('pickStudioContainerModel honors healthy saved -> healthy agent -> first healthy without silent downgrade', () => {
    expect(pickStudioContainerModel(SAMPLE_MODELS, 'antigravity-gemini-3-pro', 'codex-gpt-5.4')).toBe('antigravity-gemini-3-pro')
    expect(pickStudioContainerModel(SAMPLE_MODELS, 'degraded-model', 'antigravity-gemini-3-pro')).toBe('antigravity-gemini-3-pro')
    expect(pickStudioContainerModel(SAMPLE_MODELS, 'degraded-model', 'degraded-model')).toBe('codex-gpt-5.4')
    expect(pickStudioContainerModel([], 'codex-gpt-5.4', null)).toBeUndefined()
  })

  test('buildStudioCanvasContextPrefix builds compact structured context under 2200 chars and caps overview at 24 nodes', () => {
    const project = makeProject({ autonomy: 'max' })
    const manyNodes = Array.from({ length: 30 }, (_, i) =>
      makeNode(`node_${i + 1}`, { label: `分镜节点_${i + 1}_超长描述用于验证上下文截断与边界控制` }),
    )
    const prefix = buildStudioCanvasContextPrefix({
      project,
      nodes: manyNodes,
      selectedNodes: [manyNodes[0]],
      timelineClipCount: 4,
    })
    expect(prefix).toContain('[媒体工坊画布实时对话上下文]')
    expect(prefix).toContain(`projectId=${project.id}`)
    expect(prefix).toContain('自动执行(max)')
    expect(prefix).toContain('时间线片段=4')
    expect(prefix).toContain('node_1')
    expect(prefix).toContain('take=take_node_1')
    expect(prefix).toContain('oc-studio')
    expect(prefix).toContain('oc-studio review-input')
    expect(prefix).toContain('video_understanding.get_metadata')
    expect(prefix).toContain('video_view')
    expect(prefix.length).toBeLessThanOrEqual(2200)
  })

  test('a new session inherits the cut, constraints and voice without embedding full dialogue', () => {
    const project = makeProject({
      brief: '30 秒冬日红狐纪录片，结尾出片名',
      settings: {
        filmPlan: { id: 'plan-a', version: 1, genre: 'documentary', strictDuration: true,
          titlePlacement: 'end', titleDurationSec: 3, locks: ['duration', 'ending'],
          shots: [{ dialogue: 'private transcript' }] },
        narration: { voiceId: 'v1', emotion: '沉稳' },
        workflowTimeline: { editedBy: 'user' },
      },
    })
    const prefix = buildStudioCanvasContextPrefix({ project, nodes: [], selectedNodes: [] })
    expect(prefix).toContain('"titlePlacement":"end"')
    expect(prefix).toContain('"targetSec":30')
    expect(prefix).toContain('"timelineBy":"user"')
    expect(prefix).toContain('沉稳')
    expect(prefix).toContain(`oc-studio inspect ${project.id} --json`)
    expect(prefix).not.toContain('private transcript')
    expect(prefix.length).toBeLessThanOrEqual(2200)
  })

  test('director context carries only a current caption proof status, not notes or transcript data', () => {
    const project = makeProject()
    const proof = { status: 'checked', listening: 'private audio', highlights: [{ index: 0, note: 'private note' }] }
    const captions = makeNode('captions', {
      kind: 'proc_stt',
      outputData: { text: 'private text', captionProof: proof },
    })
    const context = (node: WorkflowNode) =>
      buildStudioCanvasContextPrefix({ project, nodes: [node], selectedNodes: [node] })
    const prefix = context(captions)
    expect(prefix).toContain(`oc-studio workflow get ${project.id} --json`)
    expect(prefix).toContain('captionProof=checked')
    expect(prefix).not.toContain('private')
    for (const status of ['skipped', 'unavailable']) {
      expect(context({ ...captions, outputData: { captionProof: { status } } })).toContain(`captionProof=${status}`)
    }
    for (const node of [
      { ...captions, stale: true },
      { ...captions, status: 'running' as const },
      { ...captions, kind: 'qa_inspect' as const },
      { ...captions, outputData: null },
      { ...captions, outputData: { captionProof: { status: 'private' } } },
    ]) {
      const unverified = context(node)
      expect(unverified).not.toContain('captionProof=')
      expect(unverified).not.toContain('private')
    }
  })
})

describe('StudioContainerDirector component', () => {
  test('renders container panel, sends message with canvas context while preserving clean displayText, and respects IME', async () => {
    const props = makeFixture()
    render(<StudioContainerDirector {...props} />)

    expect(screen.getByTestId('studio-container-director')).toBeInTheDocument()
    expect(screen.getByTestId('studio-agent-trigger')).toHaveTextContent('媒体导演专家')
    expect(screen.getByTestId('studio-model-trigger')).toHaveTextContent('GPT-5.4 Codex')

    const input = screen.getByRole('textbox', { name: '对话输入框' })
    fireEvent.change(input, { target: { value: '把开场改成金色逆光' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(props.containerChat.sendMessage).not.toHaveBeenCalled()

    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(props.containerChat.sendMessage).toHaveBeenCalledTimes(1))
    expect(input).toHaveValue('')

    const sendArg = (props.containerChat.chat.send as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]
    expect(sendArg.displayText).toBe('把开场改成金色逆光')
    expect(sendArg.text).toContain('[媒体工坊画布实时对话上下文]')
    expect(sendArg.text).toContain('把开场改成金色逆光')
  })

  test('a failed send keeps text and temporary references across drawer remount and session switch', async () => {
    const key = 'studio:test:owner:project:session'
    const draftRef = { current: '', key, restored: false }
    const attachmentDraft = createStudioAttachmentDraft(key + ':attachments')
    const sendMessage = vi.fn(async () => false)
    const props = makeFixture({ containerChat: { sendMessage }, props: { draftRef, attachmentDraft } })
    attachmentDraft.update(() => [{ key: 'a', filename: '风景.mp4', kind: 'video', uploading: false,
      media: { kind: 'video', localSrc: 'blob:temporary' } as MediaRef }])
    const { unmount } = render(<StudioContainerDirector {...props} />)
    const input = screen.getByRole('textbox', { name: '对话输入框' })
    fireEvent.change(input, { target: { value: '只改第 2 镜' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(sendMessage).toHaveBeenCalledOnce())
    unmount()
    expect(sessionStorage.getItem(key)).toBe('只改第 2 镜')
    expect(sessionStorage.getItem(key + ':attachments')).toBe('1')
    const other = render(<StudioContainerDirector {...makeFixture()} />)
    expect(screen.getByRole('textbox', { name: '对话输入框' })).toHaveValue('')
    expect(screen.queryByText('风景.mp4')).toBeNull()
    other.unmount()
    render(<StudioContainerDirector {...props} />)
    expect(screen.getByRole('textbox', { name: '对话输入框' })).toHaveValue('只改第 2 镜')
    expect(screen.getByText('风景.mp4')).toBeVisible()
    sendMessage.mockResolvedValueOnce(true)
    fireEvent.keyDown(screen.getByRole('textbox', { name: '对话输入框' }), { key: 'Enter' })
    await waitFor(() => expect(screen.queryByText('风景.mp4')).toBeNull())
    expect(sessionStorage.getItem(key)).toBeNull()
    expect(sessionStorage.getItem(key + ':attachments')).toBeNull()
  })

  test('only the current model has a checkmark, including after switching', async () => {
    const props = makeFixture()
    const { rerender } = render(<StudioContainerDirector {...props} />)
    const openAndCheck = async (label: string) => {
      const trigger = screen.getByTestId('studio-model-trigger')
      expect(trigger).toHaveTextContent(label)
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
      const menu = await screen.findByRole('menu')
      const checks = menu.querySelectorAll<SVGSVGElement>('svg.lucide-check')
      expect(checks).toHaveLength(1)
      expect(checks[0]).toBeVisible()
      expect(menu.querySelectorAll('[aria-current="true"]')).toHaveLength(1)
      const current = screen.getByRole('menuitem', { name: label })
      expect(current).toHaveAttribute('aria-current', 'true')
      expect(current).toContainElement(checks.item(0))
      expect(screen.queryByText('Degraded Model')).toBeNull()
    }

    await openAndCheck('GPT-5.4 Codex')
    const gemini = screen.getByRole('menuitem', { name: 'Gemini 3 Pro' })
    expect(gemini).toHaveAttribute('title', 'Gemini 3 Pro (Antigravity)')
    fireEvent.click(gemini)
    expect(props.containerChat.selectModel).toHaveBeenCalledWith('antigravity-gemini-3-pro')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    const containerChat = { ...props.containerChat, activeModelId: 'antigravity-gemini-3-pro' }
    rerender(<StudioContainerDirector {...props} containerChat={containerChat} />)
    await openAndCheck('Gemini 3 Pro')
  })

  test('supports agent switching, model switching, swarm toggle, master fallback, open-in-chat, and new session', async () => {
    const props = makeFixture({
      containerChat: {
        activeModelId: 'antigravity-gemini-3-pro',
        swarmSupported: true,
        swarmMode: false,
      },
    })
    render(<StudioContainerDirector {...props} />)

    // Switch agent via dropdown
    fireEvent.pointerDown(screen.getByTestId('studio-agent-trigger'), {
      button: 0,
      ctrlKey: false,
      pointerType: 'mouse',
    })
    fireEvent.click(await screen.findByText('媒体剪辑专家'))
    expect(props.containerChat.selectAgent).toHaveBeenCalledWith('studio-editor')

    // Switch model via dropdown
    fireEvent.pointerDown(screen.getByTestId('studio-model-trigger'), {
      button: 0,
      ctrlKey: false,
      pointerType: 'mouse',
    })
    fireEvent.click(await screen.findByText('GPT-5.4 Codex'))
    expect(props.containerChat.selectModel).toHaveBeenCalledWith('codex-gpt-5.4')

    // Swarm toggle
    fireEvent.click(screen.getByRole('button', { name: '切换蜂群协作模式' }))
    expect(props.containerChat.toggleSwarm).toHaveBeenCalledTimes(1)

    // Switch to Master director (with legacy count badge)
    const masterBtn = screen.getByRole('button', { name: '切换轻量画布导演' })
    expect(masterBtn).toHaveTextContent('3')
    fireEvent.click(masterBtn)
    expect(props.onSwitchToMaster).toHaveBeenCalledTimes(1)

    // Open in main chat & start new session & close
    fireEvent.click(screen.getByRole('button', { name: '在对话页打开' }))
    expect(props.onOpenChatSession).toHaveBeenCalledWith(props.containerChat.sessionId)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    expect(props.containerChat.startNewSession).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: '收起导演面板' }))
    expect(props.onClose).toHaveBeenCalledTimes(1)
  })

  test('renders stop button when sending, gentle status strip when provisioning, and supports video upload + node chips', async () => {
    const props = makeFixture({
      containerChat: { sending: true, provisioning: true },
    })
    const { rerender } = render(<StudioContainerDirector {...props} />)

    expect(screen.getByRole('status')).toHaveTextContent('正在唤醒工作空间容器')
    expect(screen.queryByRole('alert')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '停止生成' }))
    expect(props.containerChat.stop).toHaveBeenCalledTimes(1)

    // Node chip focus and remove
    fireEvent.click(screen.getByText('开场海岸'))
    expect(props.onFocusNode).toHaveBeenCalledWith('n1')
    fireEvent.click(screen.getByRole('button', { name: '移除节点引用 开场海岸' }))
    expect(props.onSelectNodes).toHaveBeenCalledWith([])

    // Video upload and send when idle
    const idleProps = makeFixture()
    rerender(<StudioContainerDirector {...idleProps} />)
    const fileInput = screen.getByLabelText('上传附件') as HTMLInputElement
    const mp4 = new File(['video-bytes'], 'ref.mp4', { type: 'video/mp4' })
    fireEvent.change(fileInput, { target: { files: [mp4] } })
    await waitFor(() => expect(idleProps.containerChat.uploadFile).toHaveBeenCalledWith(mp4))
    await waitFor(() => expect(screen.getByRole('button', { name: '发送消息' })).toBeEnabled())

    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    await waitFor(() => expect(idleProps.containerChat.sendMessage).toHaveBeenCalledTimes(1))
    const callArg = (idleProps.containerChat.sendMessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]
    expect(callArg.media).toHaveLength(1)
    expect(callArg.media[0].kind).toBe('video')
  })
})
