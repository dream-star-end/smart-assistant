import {
  ArrowUp, ArrowUpRight, AtSign, Check, ChevronDown, Crosshair, FileAudio, FileText,
  Film, Layers, Loader2, PanelRightClose, Paperclip, Plus, Sparkles, Square, Users, X,
} from 'lucide-react'
import { type SetStateAction, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useChatLiveVersion } from '../../hooks/chatLiveContext'
import { MessageList } from '../../hooks/sharedRenderers'
import type { StudioContainerChatHandle } from '../../hooks/useStudioContainerChat'
import type { MediaRef } from '../../lib/chat/frames'
import type { ChatMessage } from '../../lib/chat/model'
import { CONTINUE_PROMPT } from '../../lib/chat/render'
import { preciseRetryEligible } from '../../lib/chat/socket'
import { createStickToBottomController } from '../../lib/chat/stickToBottom'
import {
  type ChatInteraction, ChatInteractionContext,
  type ToolCardActions, ToolCardActionsContext,
} from '../../lib/chat/tool/context'
import { attachWheelFence, isScrollNavigationKey } from '../../lib/chat/wheelFence'
import {
  isModelDegraded, type ModelPickerRow, modelCostLabel, modelLabel, modelPickerRows,
  resolveContextPickerSelection, resolveCursorPickerSelection,
} from '../../lib/cursorModelPicker'
import { parseModelDisplayMeta } from '../../lib/modelDisplayMeta'
import { type StudioIuiActions, StudioIuiContext } from '../../lib/studio/iuiContext'
import type { StudioProjectView } from '../../lib/studio/types'
import { WORKFLOW_NODE_SPECS, type WorkflowNode } from '../../lib/studio/workflowTypes'
import { cn } from '../../lib/utils'
import type { CardCallbacks } from '../chat/cards'
import type { TurnActivityInfo } from '../chat/TurnActivity'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '../ui'
import { cacheDraft } from './directorDraft'
import { ModelFamilyIcon } from '../ui/ModelFamilyIcons'

export interface StudioContainerDirectorProps {
  view: StudioProjectView
  nodes: readonly WorkflowNode[]
  selectedNodeIds: readonly string[]
  containerChat: StudioContainerChatHandle
  studioIui: StudioIuiActions
  onSelectNodes: (ids: string[]) => void
  onFocusNode: (nodeId: string) => void
  onClose: () => void
  onSwitchToMaster?: () => void
  legacyTurnCount?: number
  onOpenChatSession?: (sessionId: string) => void
  focusSeq: number
  draftRef?: { current: string; key: string | null; restored: boolean }
  attachmentDraft?: ReturnType<typeof createStudioAttachmentDraft>
}

type PendingAttachment = {
  key: string
  filename: string
  kind: MediaRef['kind']
  uploading: boolean
  error?: string
  media?: MediaRef
}

/** A drawer may be closed while uploads are in flight. Only a marker, never media or
 * local URLs, survives a tab reload. The parent scopes this store to one session. */
export function createStudioAttachmentDraft(key: string | null = null) {
  let value: PendingAttachment[] = []
  const listeners = new Set<() => void>()
  return {
    snapshot: () => value,
    subscribe: (notify: () => void) => {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
    update: (edit: (old: PendingAttachment[]) => PendingAttachment[]) => {
      const next = edit(value)
      if (next.length !== value.length) cacheDraft(key, next.length ? '1' : '')
      value = next
      for (const notify of listeners) notify()
    },
  }
}

const MEDIA_ACCEPT =
  'image/*,video/mp4,video/webm,video/quicktime,video/*,audio/*,.pdf,.txt,.md,.srt,.vtt,.doc,.docx,.json,.csv'
const QUICK_STARTERS = [
  '分析我上传的参考视频节奏与分镜结构，再搭建画布',
  '检查当前画布节点与提示词连线，先给优化建议再修改',
  '为这个项目规划 3 个连贯分镜，并直接同步搭到画布上',
]
const ICON_BTN =
  'inline-flex items-center justify-center size-7 rounded-md border-0 bg-transparent text-muted cursor-pointer hover:bg-hover hover:text-fg disabled:opacity-40'

function inferMediaKind(file: File): MediaRef['kind'] {
  const mime = file.type || ''
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('video/') || /\.(mp4|webm|mov|m4v|mkv)$/i.test(file.name)) return 'video'
  if (mime.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|flac|aac)$/i.test(file.name)) return 'audio'
  return 'file'
}

function resolvePickerRowEntry(row: ModelPickerRow, activeModelId: string | undefined) {
  if (row.kind === 'plain') {
    const m = row.model
    return { key: m.id, id: m.id, label: modelLabel(m), cost: modelCostLabel(m), active: m.id === activeModelId }
  }
  if (row.kind === 'locked-plain' || row.kind === 'locked-cursor-family') return null
  const repId = row.kind === 'cursor-family'
    ? resolveCursorPickerSelection(row.row.members, row.row.family, activeModelId)
    : row.kind === 'context-family'
      ? resolveContextPickerSelection(row.row.members, row.row.spec, activeModelId)
      : row.row.members[0]?.id
  const rep = row.row.members.find((m) => m.id === repId) ?? row.row.members[0]
  if (!rep) return null
  return {
    key: `${row.kind}-${row.row.family}`, id: rep.id, label: row.row.label,
    cost: modelCostLabel(rep), active: row.row.members.some((m) => m.id === activeModelId),
  }
}

export function StudioContainerDirector(props: StudioContainerDirectorProps) {
  const {
    view, nodes, selectedNodeIds, containerChat, studioIui, onSelectNodes,
    onFocusNode, onClose, onSwitchToMaster, legacyTurnCount, onOpenChatSession, focusSeq,
  } = props
  const {
    sessionId, gate, chat, sending, status, provisioning, historyLoading,
    agents, activeAgent, models, activeModelId, swarmMode, swarmSupported,
    sendMessage, stop, retryMessage, respondPermission, selectAgent,
    selectModel, toggleSwarm, startNewSession, uploadFile,
  } = containerChat

  const liveVersion = useChatLiveVersion(chat, true)
  const messages = chat.getMessages(sessionId)
  const session = chat.getSession(sessionId)
  const closed = view.project.status === 'canceled'

  const inputRef = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const localDraft = useRef({ current: '', key: null, restored: false })
  const draftRef = props.draftRef ?? localDraft.current
  const [draft, showDraft] = useState(() => draftRef.current)
  const setDraft = useCallback((edit: SetStateAction<string>) => {
    const next = typeof edit === 'function' ? edit(draftRef.current) : edit
    draftRef.current = next
    draftRef.restored = false
    cacheDraft(draftRef.key, next)
    showDraft(next)
  }, [draftRef])
  const localAttachments = useMemo(() => createStudioAttachmentDraft(), [])
  const attachmentDraft = props.attachmentDraft ?? localAttachments
  const attachments = useSyncExternalStore(attachmentDraft.subscribe, attachmentDraft.snapshot, attachmentDraft.snapshot)
  const setAttachments = attachmentDraft.update
  const [fileDrag, setFileDrag] = useState(false)
  const [showAllNodes, setShowAllNodes] = useState(false)
  const [feed, setFeed] = useState<HTMLDivElement | null>(null)
  const sendingGuardRef = useRef(false)

  const stick = useMemo(createStickToBottomController, [])
  const follow = useMemo(() => ({
    get current() { return stick.following.current },
    set current(v: boolean) { stick.following.current = v },
    scrollToBottom: stick.scrollToBottom, jumpToBottom: stick.jumpToBottom,
    correctTo: stick.correctTo, isInteracting: stick.canRestick.isInteracting,
    onInputIdle: stick.canRestick.onInputIdle, releaseUserIntent: stick.releaseUserIntent,
  }), [stick])

  useEffect(() => (feed ? attachWheelFence(feed, stick) : undefined), [feed, stick])
  useEffect(() => { void MessageList.preload() }, [])
  useEffect(() => {
    showDraft(draftRef.current)
    if (focusSeq > 0) inputRef.current?.focus({ preventScroll: true })
  }, [focusSeq, draftRef])

  const nodesById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes])
  const selectedNodes = useMemo(
    () => selectedNodeIds.map((id) => nodesById.get(id)).filter((n): n is WorkflowNode => Boolean(n)),
    [selectedNodeIds, nodesById],
  )
  const unselectedNodes = useMemo(
    () => nodes.filter((n) => !selectedNodeIds.includes(n.id)),
    [nodes, selectedNodeIds],
  )

  const healthyModels = useMemo(() => models.filter((m) => !isModelDegraded(m)), [models])
  const pickerEntries = useMemo(
    () => modelPickerRows(healthyModels).map((r) => resolvePickerRowEntry(r, activeModelId)).filter((x): x is NonNullable<typeof x> => Boolean(x)),
    [healthyModels, activeModelId],
  )
  const activeModelObj = useMemo(() => models.find((m) => m.id === activeModelId), [models, activeModelId])
  const activeModelRawLabel = activeModelObj ? modelLabel(activeModelObj) : (activeModelId ?? '默认模型')
  const activeModelMeta = useMemo(() => parseModelDisplayMeta(activeModelRawLabel, activeModelId), [activeModelRawLabel, activeModelId])

  const uploadingCount = attachments.filter((a) => a.uploading).length
  const readyMedia = useMemo(
    () => attachments.map((a) => a.media).filter((m): m is MediaRef => Boolean(m)),
    [attachments],
  )

  const addFiles = useCallback((fileList: FileList | File[]) => {
    const files = Array.from(fileList)
    if (!files.length || closed) return
    for (const file of files) {
      const key = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      setAttachments((prev) => [...prev, { key, filename: file.name, kind: inferMediaKind(file), uploading: true }])
      void uploadFile(file)
        .then((media) => setAttachments((prev) => prev.map((it) => (it.key === key ? { ...it, kind: media.kind, uploading: false, media } : it))))
        .catch(() => setAttachments((prev) => prev.map((it) => (it.key === key ? { ...it, uploading: false, error: '上传失败' } : it))))
    }
  }, [closed, uploadFile, setAttachments])

  const timelineClipCount = view.workflow?.timeline?.clips.length

  const dispatchText = useCallback(async (rawText: string, fromComposer = false): Promise<boolean> => {
    if (closed || sending || sendingGuardRef.current || (fromComposer && uploadingCount > 0)) return false
    const media = fromComposer ? readyMedia : []
    const trimmed = rawText.trim()
    if (!trimmed && !media.length) return false
    sendingGuardRef.current = true
    if (feed) stick.jumpToBottom(feed)
    try {
      const ok = await sendMessage({ text: trimmed, nodes, selectedNodes, timelineClipCount, media: media.length ? media : undefined })
      if (ok && fromComposer) {
        if (draftRef.current === rawText) setDraft('')
        if (media.length) setAttachments((cur) => cur.filter((a) => !a.media || !media.includes(a.media)))
      }
      return ok
    } catch {
      return false
    } finally {
      sendingGuardRef.current = false
    }
  }, [closed, sending, uploadingCount, readyMedia, feed, stick, sendMessage, nodes, selectedNodes, timelineClipCount, draftRef, setDraft, setAttachments])

  const onEditResend = useCallback((message: ChatMessage) => {
    setDraft((cur) => (cur ? `${cur}\n${message.text}` : message.text))
    inputRef.current?.focus({ preventScroll: true })
  }, [setDraft])
  const onQuote = useCallback((message: ChatMessage) => {
    const quoted = message.text.trim().split('\n').map((line) => `> ${line}`).join('\n')
    setDraft((cur) => `${cur ? `${cur}\n` : ''}${quoted}\n`)
    inputRef.current?.focus({ preventScroll: true })
  }, [setDraft])

  const chatInteraction = useMemo<ChatInteraction>(
    () => ({ sendUserText: (text: string) => dispatchText(text, false), busy: sending || closed, sessionId }),
    [dispatchText, sending, closed, sessionId],
  )
  const toolCardActions = useMemo<ToolCardActions>(
    () => ({ swarmMode, onExitSwarmMode: swarmMode ? toggleSwarm : undefined, studio: { getAuth: () => studioIui.auth } }),
    [swarmMode, toggleSwarm, studioIui.auth],
  )
  const cardCallbacks = useMemo<CardCallbacks>(() => ({
    onContinue: () => { void dispatchText(CONTINUE_PROMPT, false) },
    onStartNewSession: () => { startNewSession() },
    onRetrySend: (msg) => retryMessage(msg.id),
    onContinueInterrupted: (errMsg) => chat.continueInterruptedTurn({ sessId: sessionId, errorMessageId: errMsg.id, agentId: activeAgent.id }),
    onEditResend,
    onQuote,
    onEditQueued: (msg) => { const t = chat.editQueuedMessage(sessionId, msg.id); if (t) { setDraft(t); inputRef.current?.focus({ preventScroll: true }) } },
    onDeleteQueued: (msg) => { chat.discardQueuedMessage(sessionId, msg.id) },
    onSendQueuedNow: (msg) => { chat.sendQueuedNow(sessionId, msg.id) },
    resolveRetryTarget: (cmid) => {
      const m = chat.getMessages(sessionId).find((x) => x.role === 'user' && x.id === cmid && x.status === 'error')
      return m && preciseRetryEligible(m) ? m : undefined
    },
    onFetchTapeRecordPayload: (t, o, e, s) => chat.fetchTapeRecordPayload(sessionId, t, o, e, s),
    onPeekTapeRecordPayload: (t, o, e) => chat.peekTapeRecordPayload(sessionId, t, o, e),
    onFetchUserMessagePayload: (m, e, s) => chat.fetchUserMessagePayload(sessionId, m, e, s),
    onPeekUserMessagePayload: (m, e) => chat.peekUserMessagePayload(sessionId, m, e),
  }), [dispatchText, startNewSession, retryMessage, chat, sessionId, activeAgent.id, onEditResend, onQuote, setDraft])

  const turnActivity = useMemo<TurnActivityInfo | null>(() => {
    void liveVersion
    const dispatch = chat.dispatchStatus(sessionId)
    if (!sending && !dispatch) return null
    return {
      agentName: activeAgent.name, dispatch, startedAt: session?._turnStartedAt ?? null,
      lastFrameAt: session?._lastFrameAt, statusSince: session?._turnStatusSince,
      transport: status.cls, turnStatus: session?._turnStatus ?? null,
      recoveryStatus: session?._recoveryStatus ?? null, coldStart: provisioning,
    }
  }, [liveVersion, chat, sessionId, sending, activeAgent.name, session, status.cls, provisioning])

  const statusBannerText = useMemo(() => {
    if (provisioning || gate.phase.kind === 'provisioning') return '正在唤醒工作空间容器，稍候即可对话…'
    if (gate.phase.kind === 'checking' || gate.phase.kind === 'opening') return '正在连接容器智能体…'
    if (status.cls === 'connecting') return status.label || '正在连接容器对话引擎…'
    if (status.cls === 'disconnected' && gate.access) return '连接已断开，正在自动重连…'
    return null
  }, [provisioning, gate.phase.kind, gate.access, status.cls, status.label])

  return (
    <aside
      className="flex flex-col h-full min-h-0 bg-surface text-fg border-l border-border"
      aria-label="媒体工坊容器对话"
      data-testid="studio-container-director"
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault(); e.dataTransfer.dropEffect = closed ? 'none' : 'copy'
        if (!closed) setFileDrag(true)
      }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFileDrag(false) }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return
        e.preventDefault(); e.stopPropagation(); setFileDrag(false)
        addFiles(e.dataTransfer.files)
      }}
    >
      <header className="flex flex-col gap-1.5 px-3 py-2 border-b border-border shrink-0 pt-[max(8px,env(safe-area-inset-top,0px))]">
        <div className="flex items-center gap-1 min-w-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" data-testid="studio-agent-trigger" aria-label="切换专家" title={activeAgent.description || activeAgent.name}
                className="inline-flex items-center gap-1.5 min-w-0 max-w-[168px] px-2 py-1 rounded-md border border-transparent bg-transparent text-body font-semibold text-fg cursor-pointer hover:bg-hover">
                {activeAgent.avatarEmoji
                  ? <span aria-hidden className="text-sm leading-none shrink-0">{activeAgent.avatarEmoji}</span>
                  : <Sparkles size={15} className="text-accent shrink-0" />}
                <span className="truncate">{activeAgent.name}</span>
                <ChevronDown size={13} className="text-muted shrink-0" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-72 w-64 overflow-y-auto">
              <DropdownMenuLabel>切换专家</DropdownMenuLabel>
              {agents.map((agent) => (
                <DropdownMenuItem key={agent.id} onSelect={() => selectAgent(agent.id)} className="gap-2">
                  <Check size={14} className={cn('shrink-0 text-accent', agent.id !== activeAgent.id && 'opacity-0')} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{agent.name}</span>
                    {agent.description && <span className="block truncate text-caption text-muted">{agent.description}</span>}
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>

          <div className="flex-1" />
          <button type="button" className={ICON_BTN} aria-label="新建对话" title="新建工坊对话" onClick={() => startNewSession()}><Plus size={15} /></button>
          {onOpenChatSession && (
            <button type="button" className={ICON_BTN} aria-label="在对话页打开" title="在完整对话页打开此会话" onClick={() => onOpenChatSession(sessionId)}><ArrowUpRight size={15} /></button>
          )}
          {onSwitchToMaster && (
            <button type="button" className={cn(ICON_BTN, 'relative')} aria-label="切换轻量画布导演"
              title={legacyTurnCount ? `切换轻量画布导演（含 ${legacyTurnCount} 条历史记录）` : '切换轻量画布导演'} onClick={onSwitchToMaster}>
              <Layers size={15} />
              {legacyTurnCount && legacyTurnCount > 0 ? (
                <span className="absolute -top-0.5 -right-0.5 min-w-3.5 h-3.5 px-1 inline-flex items-center justify-center rounded-full bg-accent text-accent-fg text-micro leading-none font-medium">
                  {legacyTurnCount > 99 ? '99+' : legacyTurnCount}
                </span>
              ) : null}
            </button>
          )}
          <button type="button" className={ICON_BTN} aria-label="收起导演面板" title="收起导演面板" onClick={onClose}><PanelRightClose size={16} /></button>
        </div>

        <div className="flex items-center gap-1.5 min-w-0">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" data-testid="studio-model-trigger" aria-label="切换模型" title={`当前模型：${activeModelRawLabel}`}
                className="inline-flex items-center gap-1.5 min-w-0 max-w-full px-2 py-0.5 rounded-full border border-border bg-bg/70 text-caption font-medium text-muted cursor-pointer hover:text-fg hover:border-accent/50">
                <ModelFamilyIcon model={`${activeModelId ?? ''} ${activeModelRawLabel}`} size={13} className="shrink-0 text-accent" />
                <span className="truncate">{activeModelMeta.cleanName}</span>
                <ChevronDown size={12} className="shrink-0 text-faint" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="max-h-72 w-72 overflow-y-auto">
              <DropdownMenuLabel>选择模型</DropdownMenuLabel>
              <DropdownMenuSeparator />
              {pickerEntries.length === 0 ? (
                <DropdownMenuItem disabled>暂无可选模型</DropdownMenuItem>
              ) : (
                pickerEntries.map((entry) => {
                  const parsed = parseModelDisplayMeta(entry.label, entry.id)
                  return (
                    <DropdownMenuItem key={entry.key} title={entry.label} aria-current={entry.active || undefined}
                      onSelect={() => selectModel(entry.id)} className="gap-2">
                      <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center text-accent">
                        {entry.active && <Check size={14} />}
                      </span>
                      <ModelFamilyIcon model={`${entry.id} ${entry.label}`} size={14} className="shrink-0 text-muted" />
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="truncate">{parsed.cleanName}</span>
                        {parsed.tags.map((tag) => (
                          <span key={tag.label} className={cn('shrink-0 rounded-full px-1.5 py-0.5 text-micro font-medium leading-none', tag.tone === 'accent' ? 'bg-accent-soft text-accent' : tag.tone === 'info' ? 'bg-info-soft text-info' : 'bg-hover text-muted')}>
                            {tag.label}
                          </span>
                        ))}
                      </span>
                      {entry.cost && <span className="shrink-0 tabular-nums text-caption text-faint">{entry.cost}</span>}
                    </DropdownMenuItem>
                  )
                })
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          <span className="ml-auto text-caption px-[7px] py-[2px] rounded-full bg-hover text-muted whitespace-nowrap">
            {view.project.autonomy === 'max' ? '自动执行' : '开拍前确认'}
          </span>
        </div>
      </header>

      {statusBannerText && (
        <output className="flex items-center gap-1.5 px-3 py-1.5 text-caption text-accent bg-accent-soft border-b border-border/60 shrink-0">
          <Loader2 size={12} className="animate-spin shrink-0" />
          <span className="truncate">{statusBannerText}</span>
        </output>
      )}

      <div
        ref={setFeed}
        onScroll={(e) => stick.onScroll(e.currentTarget)}
        onWheel={() => stick.markUserIntent()}
        onTouchStart={() => stick.beginDirectManipulation()}
        onTouchEnd={() => stick.endDirectManipulation()}
        onTouchCancel={() => stick.endDirectManipulation()}
        onKeyDown={(e) => { if (isScrollNavigationKey(e)) stick.markUserIntent() }}
        className="relative min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-contain [&_[data-testid=timeline-short-list]]:space-y-3 [&_[data-testid=timeline-short-list]]:px-3 [&_[data-testid=timeline-short-list]]:py-3 [&_[data-testid=timeline-footer]]:pb-2"
      >
        {messages.length === 0 && !sending ? (
          <section className="flex flex-col gap-2 p-4">
            <h3 className="m-0 text-section font-semibold">和 {activeAgent.name} 一起创作</h3>
            <p className="mb-1 text-meta leading-relaxed text-muted">可直接上传参考视频、图片或剧本，由完整容器智能体实时搭建并操作左侧画布。</p>
            {QUICK_STARTERS.map((prompt) => (
              <button type="button" key={prompt} disabled={sending || closed}
                className="text-left px-3 py-2 text-meta leading-relaxed rounded-lg border border-border bg-surface text-fg cursor-pointer hover:enabled:border-accent"
                onClick={() => { setDraft((cur) => (cur ? `${cur} ${prompt}` : prompt)); inputRef.current?.focus({ preventScroll: true }) }}>
                {prompt}
              </button>
            ))}
            {legacyTurnCount && legacyTurnCount > 0 && onSwitchToMaster ? (
              <button type="button" className="mt-1 self-start text-caption text-accent bg-transparent border-0 p-0 cursor-pointer hover:underline" onClick={onSwitchToMaster}>
                查看轻量画布导演历史（{legacyTurnCount} 条）
              </button>
            ) : null}
          </section>
        ) : (
          <StudioIuiContext.Provider value={studioIui}>
            <ToolCardActionsContext.Provider value={toolCardActions}>
              <ChatInteractionContext.Provider value={chatInteraction}>
                <MessageList
                  processDisclosure key={sessionId} sessionId={sessionId} messages={messages}
                  messageRevision={liveVersion} sending={sending} liveTurnUsage={session?._liveTurnUsage}
                  turnActivity={turnActivity} transientNotice={chat.getTransientNotice(sessionId)}
                  historyLoading={historyLoading} scrollParent={feed} followBottomRef={follow}
                  cb={cardCallbacks} onRespondPermission={respondPermission}
                />
              </ChatInteractionContext.Provider>
            </ToolCardActionsContext.Provider>
          </StudioIuiContext.Provider>
        )}
      </div>

      <footer className="border-t border-border px-3 pt-2.5 pb-[max(12px,env(safe-area-inset-bottom,0px))] flex flex-col gap-2 shrink-0">
        <div className="flex flex-col gap-1.5 px-2.5 py-2 border border-border rounded-lg bg-bg/60 focus-within:border-accent">
          {draftRef.restored && !closed && (
            <p role="status" className="text-caption text-muted">已恢复文字草稿，发送前请核对节点引用。</p>
          )}
          {fileDrag && (
            <output className="block rounded-md border border-dashed border-accent bg-accent-soft p-3 text-center text-meta text-accent">
              松开以上传视频、图片、音频或文档
            </output>
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {attachments.map((att) => (
                <span key={att.key} className={cn('inline-flex items-center gap-1 max-w-full px-2 py-1 rounded-md border text-caption', att.error ? 'oc-callout-danger text-danger' : 'border-border bg-surface text-fg')}>
                  {att.uploading ? <Loader2 size={12} className="animate-spin text-accent shrink-0" />
                    : att.kind === 'image' && att.media?.localSrc ? <img src={att.media.localSrc} alt={att.filename} className="size-4 rounded object-cover shrink-0" />
                    : att.kind === 'video' ? <Film size={12} className="text-accent shrink-0" />
                    : att.kind === 'audio' ? <FileAudio size={12} className="text-accent shrink-0" />
                    : <FileText size={12} className="text-muted shrink-0" />}
                  <span className="truncate max-w-[140px]">{att.filename}</span>
                  {att.error && <span className="shrink-0">{att.error}</span>}
                  <button type="button" className="inline-flex items-center border-0 bg-transparent text-muted cursor-pointer p-0.5 hover:text-fg" aria-label={`移除附件 ${att.filename}`} onClick={() => setAttachments((p) => p.filter((x) => x.key !== att.key))}><X size={11} /></button>
                </span>
              ))}
            </div>
          )}
          {selectedNodes.length > 3 && (
            <button type="button" className="self-start text-meta text-muted bg-transparent border-0 p-0 cursor-pointer hover:text-fg" aria-expanded={showAllNodes} onClick={() => setShowAllNodes((o) => !o)}>
              已引用 {selectedNodes.length} 个节点 · {showAllNodes ? '收起' : '查看'}
            </button>
          )}
          {selectedNodes.length > 0 && (showAllNodes || selectedNodes.length <= 3) && (
            <div className="flex flex-wrap gap-1 max-h-24 overflow-y-auto">
              {selectedNodes.map((n) => (
                <span key={n.id} className="inline-flex min-w-0 max-w-full items-center gap-0.5 px-1.5 py-0.5 rounded-full border border-border bg-surface text-caption">
                  <button type="button" className="inline-flex min-w-0 items-center gap-[3px] border-0 bg-transparent text-fg cursor-pointer p-0 text-caption" onClick={() => onFocusNode(n.id)} title={`${WORKFLOW_NODE_SPECS[n.kind].label} · 点击定位`}>
                    <Crosshair size={11} className="shrink-0" /><span className="truncate">{n.label}</span>
                  </button>
                  <button type="button" className="inline-flex items-center border-0 bg-transparent text-muted cursor-pointer p-px" aria-label={`移除节点引用 ${n.label}`} onClick={() => onSelectNodes(selectedNodeIds.filter((id) => id !== n.id))}><X size={11} /></button>
                </span>
              ))}
            </div>
          )}
          <textarea
            ref={inputRef} rows={2} maxLength={12000} disabled={closed} aria-label="对话输入框"
            className="w-full border-0 bg-transparent text-fg resize-none outline-none text-body leading-[1.45] font-sans [field-sizing:content] min-h-10 max-h-36 max-md:text-base"
            placeholder={closed ? '项目已取消' : selectedNodes.length > 0 ? `针对选中的 ${selectedNodes.length} 个节点发消息…` : '发消息、拖入视频/图片/剧本，或 @ 引用画布节点…'}
            value={draft}
            onPaste={(e) => { if (!closed && e.clipboardData.files.length) { e.preventDefault(); addFiles(e.clipboardData.files) } }}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
              e.preventDefault()
              if (!e.repeat && !sending) void dispatchText(draft, true)
            }}
          />
          <div className="flex items-center gap-1.5">
            <input type="file" multiple hidden accept={MEDIA_ACCEPT} ref={fileInputRef} aria-label="上传附件" disabled={closed}
              onChange={(e) => { if (e.target.files) addFiles(e.target.files); e.target.value = ''; inputRef.current?.focus({ preventScroll: true }) }} />
            <button type="button" aria-label="上传视频、图片或文档" title="上传图片、视频（MP4/WebM/MOV）、音频或文档" className={ICON_BTN} disabled={closed} onClick={() => fileInputRef.current?.click()}><Paperclip size={16} /></button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" aria-label="引用画布节点" title="引用画布上的节点" disabled={unselectedNodes.length === 0} className={ICON_BTN}><AtSign size={15} /></button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-h-60 w-56 overflow-y-auto">
                <DropdownMenuLabel>引用画布节点</DropdownMenuLabel>
                {unselectedNodes.length > 1 && <DropdownMenuItem onSelect={() => onSelectNodes(nodes.map((n) => n.id))}>全部节点 ({nodes.length})</DropdownMenuItem>}
                {unselectedNodes.map((n) => (
                  <DropdownMenuItem key={n.id} onSelect={() => { onSelectNodes([...selectedNodeIds, n.id]); inputRef.current?.focus({ preventScroll: true }) }}>
                    <span className="truncate">{n.label}</span>
                    <span className="ml-auto shrink-0 text-caption text-faint">{WORKFLOW_NODE_SPECS[n.kind].shortLabel}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            {swarmSupported && (
              <button type="button" aria-pressed={swarmMode} aria-label="切换蜂群协作模式" title="开启/关闭 Antigravity 多 Agent 蜂群协作" onClick={toggleSwarm}
                className={cn('inline-flex items-center gap-1 h-7 px-2 rounded-full border text-caption font-medium cursor-pointer', swarmMode ? 'border-accent/50 bg-accent-soft text-accent' : 'border-border bg-surface text-muted hover:text-fg')}>
                <Users size={12} /><span>蜂群</span>
              </button>
            )}
            <div className="flex-1" />
            {sending ? (
              <button type="button" className="inline-flex items-center gap-[5px] h-[30px] px-2.5 rounded-md border-0 bg-danger text-danger-fg text-meta font-medium cursor-pointer" onClick={stop} aria-label="停止生成">
                <Square size={13} /> 停止
              </button>
            ) : (
              <button type="button" aria-label="发送消息" title="Enter 发送，Shift+Enter 换行"
                className="inline-flex items-center justify-center size-[30px] rounded-md border-0 bg-accent text-accent-fg cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                disabled={closed || uploadingCount > 0 || (!draft.trim() && readyMedia.length === 0)}
                onClick={() => void dispatchText(draft, true)}>
                <ArrowUp size={16} strokeWidth={2.4} />
              </button>
            )}
          </div>
        </div>
      </footer>
    </aside>
  )
}
