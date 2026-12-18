// A persistent canvas owns selection, camera and layout. URL-addressable inspectors
// cover only the canvas, never the director or its draft.
import {
  ChevronUp,
  Clapperboard,
  Download,
  GalleryThumbnails,
  MessageSquare,
  Moon,
  PanelRightOpen,
  Play,
  Settings2,
  Sparkles,
  Sun,
  Workflow,
  X,
} from 'lucide-react'
import {
  type CSSProperties,
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { useViewportClass } from '../../hooks/useMdViewport'
import {
  studioApi,
  studioErrorText,
  UPLOAD_AUDIO_TYPES,
  UPLOAD_IMAGE_TYPES,
} from '../../lib/studio/api'
import { shotCard } from '../../lib/studio/model'
import {
  assetKey,
  canvasMedia,
  type CanvasMedia,
  MaterialPreview,
  useCanvasNotes,
} from './StudioCanvasMedia'
import { layoutKey } from './StudioCanvasLayout'
import { type StudioPage, type StudioRoute } from '../../lib/studio/path'
import { workStage } from '../../lib/studio/stage'
import type { ProvidersView, StudioProject, StudioProjectView } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { StudioCanvas } from './StudioCanvas'
import { StudioCut } from './StudioCut'
import { StudioDirector } from './StudioDirector'
import { type FlowOpen, StudioFlow, flowStatus } from './StudioFlow'
import { BriefPage, PlanningStage } from './pages/Brief'
import { FinalPage } from './pages/Final'
import { ImageStudioPage } from './pages/ImageStudio'
import { MusicPage } from './pages/Music'
import { ReviewPage } from './pages/Review'
import { VoicePage } from './pages/Voice'
import { StudioWorkflowShell } from './StudioWorkflowShell'
import './StudioWorkspace.css'

interface Props {
  auth: AuthSession
  projectId: string
  view: StudioProjectView
  page: StudioPage
  shot?: string
  providers: ProvidersView
  navigate: (route: StudioRoute, replace?: boolean) => void
  onEdit: () => void
  onProject: (project: StudioProject) => void
  onCycleTheme: () => void
  dark: boolean
  reload: () => Promise<void>
  refresh: () => void
}
type Request = { id: string; seq: number }
const labels = {
  brief: '项目需求',
  image: '画面设定',
  voice: '配音与音色',
  music: '配乐与混音',
  final: '成片与导出',
  review: '镜头审阅',
  board: '画布',
}
const bound = (n: number) => Math.min(550, Math.max(308, n))

export function StudioWorkspace(props: Props) {
  const [surface, setSurface] = useState<'workflow' | 'legacy'>(() =>
    props.view.workflow !== undefined ? 'workflow' : 'legacy',
  )
  const userForcedLegacy = useRef(false)
  useEffect(() => {
    if (props.view.workflow !== undefined && !userForcedLegacy.current && surface === 'legacy') {
      setSurface('workflow')
    }
  }, [props.view.workflow, surface])

  if (surface === 'workflow') {
    return (
      <StudioWorkflowShell
        auth={props.auth}
        projectId={props.projectId}
        view={props.view}
        page={props.page}
        providers={props.providers}
        dark={props.dark}
        onCycleTheme={props.onCycleTheme}
        navigate={props.navigate}
        onEdit={props.onEdit}
        onProject={props.onProject}
        reload={props.reload}
        refresh={props.refresh}
        onSwitchLegacy={() => {
          userForcedLegacy.current = true
          setSurface('legacy')
        }}
      />
    )
  }
  return (
    <LegacyStudioWorkspace
      {...props}
      onSwitchWorkflow={
        props.view.workflow !== undefined
          ? () => {
              userForcedLegacy.current = false
              setSurface('workflow')
            }
          : undefined
      }
    />
  )
}

function LegacyStudioWorkspace(props: Props & { onSwitchWorkflow?: () => void }) {
  const { view, auth, projectId, page, navigate, onEdit, refresh, providers } = props
  const { project } = view
  const size = useViewportClass()
  const compact = size === 'compact' || size === 'medium'
  const [showFlow, setShowFlow] = useState(false)
  const activeRequest = useRef(0)
  const [flowRequest, setFlowRequest] = useState<FlowOpen | null>(null)
  const flow = useMemo(() => flowStatus(view, providers), [view, providers])
  const [editing, setEditing] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const [upload, setUpload] = useState('')
  const uploading = useRef<symbol | null>(null)
  useLayoutEffect(
    () => () => {
      uploading.current = null
    },
    [auth, projectId],
  )
  const [note, setNote] = useState<{ key: string; text: string } | null>(null)
  const [detail, setDetail] = useState('')
  const { notes, save } = useCanvasNotes(layoutKey(auth.snapshot().token, projectId))
  const media = useMemo(() => [...canvasMedia(view), ...notes], [view, notes])
  const byKey = useMemo(() => new Map(media.map((m) => [m.key, m])), [media])
  const inspected = byKey.get(detail)
  const [collapsed, setCollapsed] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [width, setWidth] = useState<number>()
  const [focusSeq, setFocusSeq] = useState(0)
  const [focus, setFocus] = useState<Request | null>(null)
  const [preview, setPreview] = useState<Request | null>(null)
  const [follow, setFollow] = useState(false)
  const [selected, setSelected] = useState<string[]>(() => (props.shot ? [props.shot] : []))
  const liveSelection = useRef(selected)
  useLayoutEffect(() => {
    liveSelection.current = selected
  }, [selected])
  const director = useRef<HTMLDivElement>(null)
  const mobileToggle = useRef<HTMLButtonElement>(null)
  const handleSelect = useCallback((ids: string[]) => {
    setSelected(ids)
  }, [])
  const cards = useMemo(
    () =>
      view.shots
        .slice()
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((s) => shotCard(view, s)),
    [view],
  )
  const hasShots = !!cards.length
  const stage = workStage(view)
  const refs = selected.flatMap((id) => byKey.get(id) ?? [])
  const shotIds = selected.filter((id) => !id.includes(':'))
  const linked = refs.length === 1 ? refs[0]?.shot : undefined
  const toolTargets =
    shotIds.length || !linked || !view.shots.some((s) => s.id === linked) ? shotIds : [linked]
  const canvasOnly = page === 'board' && !editing && !showFlow && !note && !inspected
  const resetTools = () => {
    activeRequest.current++
    setShowFlow(false)
    setEditing(false)
    setPreview(null)
    setDetail('')
    setNote(null)
  }
  const visible = compact ? sheet : !collapsed
  const board = page === 'board'
  const setPage = (p: StudioPage, shot?: string) => {
    onEdit()
    setSheet(false)
    resetTools()
    if (p !== page || props.shot !== shot)
      navigate({ kind: 'project', id: projectId, page: p, ...(shot ? { shot } : {}) })
  }
  const review = (id: string) => {
    setSelected([id])
    setPage('review', id)
  }
  const locate = (id: string) => {
    setPage('board')
    setSelected([id])
    setFocus((last) => ({ id, seq: (last?.seq ?? 0) + 1 }))
  }
  const play = (id: string) => {
    setPage('board')
    setEditing(true)
    setPreview((last) => ({ id, seq: (last?.seq ?? 0) + 1 }))
  }
  const openDirector = (focusInput: boolean) => {
    if (compact && showFlow) resetTools()
    setCollapsed(false)
    if (compact) setSheet(true)
    if (focusInput) setFocusSeq((n) => n + 1)
  }
  const closeDirector = () => {
    if (compact) {
      setSheet(false)
      mobileToggle.current?.focus()
    } else setCollapsed(true)
  }
  const tool = (kind: 'brief' | 'image' | 'voice' | 'music' | 'director') => {
    if (kind === 'director') openDirector(true)
    else setPage(kind)
  }
  const openFlow = (options?: Omit<FlowOpen, 'seq'>) => {
    setPage('board')
    setShowFlow(true)
    setFlowRequest({ seq: activeRequest.current, ...options })
  }
  function inspect(item: CanvasMedia) {
    setSelected([item.key])
    if (item.origin === 'flow') openFlow({ showAsset: item.resource })
    else if (item.origin === 'creative' && providers.creative)
      openFlow({ tools: { prompt: '', history: true, assetId: item.resource } })
    else {
      setPage('board')
      if (item.kind === 'note') setNote({ key: item.key, text: item.text ?? '' })
      else setDetail(item.key)
    }
  }
  async function importFiles(files: File[]) {
    if (uploading.current || !files.length) return
    const token = Symbol()
    uploading.current = token
    const epoch = auth.snapshot().epoch
    const current = () => uploading.current === token && auth.snapshot().epoch === epoch
    const ids: string[] = []
    const errors: string[] = []
    try {
      for (const file of files) {
        if (!current()) return
        setUpload('正在上传 · ' + file.name)
        try {
          const a = await studioApi.uploadAsset(auth, projectId, file, [
            ...UPLOAD_IMAGE_TYPES,
            ...UPLOAD_AUDIO_TYPES,
          ])
          ids.push(assetKey(a.id))
        } catch (e) {
          errors.push(file.name + '：' + studioErrorText(e))
        }
      }
      if (!current()) return
      if (ids.length) {
        refresh()
        if (liveSelection.current === selected) {
          setFocus((last) => ({ id: ids[0], seq: (last?.seq ?? 0) + 1 }))
          setSelected(ids)
        }
      }
      setUpload(errors.join('；'))
    } finally {
      if (uploading.current === token) uploading.current = null
    }
  }
  const pointerResize = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    const right = director.current?.getBoundingClientRect().right
    if (right) setWidth(bound(right - event.clientX))
  }
  useEffect(() => {
    if (page === 'review' && props.shot) setSelected([props.shot])
    if (!board) {
      activeRequest.current++
      setPreview(null)
      setEditing(false)
      setShowFlow(false)
      setDetail('')
      setNote(null)
    }
    setSheet(false)
  }, [board, page, props.shot])
  useEffect(() => {
    if (!compact) setSheet(false)
    else if (sheet) director.current?.focus()
  }, [compact, sheet])

  // Follow new work, not every poll. A camera move must never change the target of a draft.
  const previous = useRef(cards)
  useEffect(() => {
    const prev = previous.current
    previous.current = cards
    if (!follow || !canvasOnly || prev === cards) return
    const before = new Map(prev.map((c) => [c.shot.id, c]))
    const target = cards.find((c) => {
      const old = before.get(c.shot.id)
      return (
        !old ||
        c.shot.status !== old.shot.status ||
        c.shown?.id !== old.shown?.id ||
        c.running?.id !== old.running?.id ||
        c.versions !== old.versions
      )
    })
    if (target) setFocus((last) => ({ id: target.shot.id, seq: (last?.seq ?? 0) + 1 }))
  }, [cards, follow, canvasOnly])
  const prevMedia = useRef(byKey)
  useEffect(() => {
    const last = prevMedia.current
    prevMedia.current = byKey
    if (!follow || !canvasOnly) return
    const changed = media.find((m) => m.status !== last.get(m.key)?.status)
    if (changed) setFocus((f) => ({ id: changed.key, seq: (f?.seq ?? 0) + 1 }))
  }, [byKey, media, follow, canvasOnly])

  const showStage = (current: StudioPage) => {
    switch (current) {
      case 'brief':
        return (
          <BriefPage
            auth={auth}
            view={view}
            providers={providers}
            onProject={props.onProject}
            onReload={props.reload}
            onDeleted={() => navigate({ kind: 'home' }, true)}
            onEdit={onEdit}
          />
        )
      case 'image':
        return (
          <ImageStudioPage auth={auth} view={view} providers={providers} onReload={props.reload} />
        )
      case 'voice':
        return (
          <VoicePage
            auth={auth}
            view={view}
            providers={providers}
            onReload={props.reload}
            onOpenShot={review}
            onEdit={onEdit}
          />
        )
      case 'music':
        return (
          <MusicPage
            onGenerate={providers.creative ? () => openFlow({ tools: { kind: 'music', prompt: '' } }) : undefined}
            auth={auth}
            view={view}
            providers={providers}
            onReload={props.reload}
            onOpenShot={review}
          />
        )
      case 'review':
        return (
          <ReviewPage
            auth={auth}
            view={view}
            shotId={props.shot}
            onBack={() => setPage('board')}
            onReload={refresh}
          />
        )
      case 'final':
        return (
          <FinalPage
            auth={auth}
            view={view}
            onOpenBoard={() => setPage('board')}
            onReload={refresh}
          />
        )
      default:
        return null
    }
  }
  const common = {
    auth,
    view,
    cards,
    selected: shotIds,
    onSelect: handleSelect,
    onOpenShot: review,
  }
  return (
    <div
      className="sw-shell"
      data-tool={page}
      data-stage={stage}
      data-testid="studio-workspace"
      style={width ? ({ '--sw-width': `${width}px` } as CSSProperties) : undefined}
    >
      <header className="sw-top" inert={compact && sheet}>
        <div className="sw-brand">
          <a
            href="/studio"
            aria-label="媒体工坊项目列表"
            onClick={(e) => {
              e.preventDefault()
              navigate({ kind: 'home' })
            }}
          >
            <Clapperboard size={23} />
            <span>媒体工坊</span>
          </a>
          <span className="sw-slash">/</span>
          <button
            type="button"
            className="sw-project"
            aria-label="项目设置"
            title={project.title + ' · 项目设置'}
            onClick={() => setPage('brief')}
          >
            <b>{project.title || '未命名影片'}</b>
            <Settings2 size={15} />
          </button>
        </div>
        <div className="sw-buttons">
          {props.onSwitchWorkflow && (
            <button
              type="button"
              aria-label="切换工作流画布"
              title="切换到新版节点工作流画布"
              onClick={props.onSwitchWorkflow}
            >
              <Workflow size={16} />
              <span>工作流</span>
            </button>
          )}
          <a href="/" className="sw-chatlink" title="回到对话" aria-label="回到对话">
            <MessageSquare size={16} />
          </a>
          <button
            type="button"
            aria-label="精剪时间轴"
            aria-pressed={editing}
            title="精剪时间轴"
            disabled={!hasShots}
            onClick={() => {
              setPage('board')
              setEditing(!editing)
            }}
          >
            <GalleryThumbnails size={16} />
            <span>精剪</span>
          </button>
          <button
            type="button"
            className="sw-quiet"
            title="切换主题"
            aria-label="切换主题"
            onClick={props.onCycleTheme}
          >
            {props.dark ? <Sun size={17} /> : <Moon size={17} />}
          </button>
          <button
            type="button"
            className="sw-play"
            aria-label="预览分镜"
            title="从头预览分镜"
            disabled={!hasShots}
            onClick={() => play(cards[0]!.shot.id)}
          >
            <Play size={15} />
            <span>预览</span>
          </button>
          <button
            type="button"
            className="sw-export"
            aria-label="导出成片"
            title="成片与导出"
            onClick={() => setPage('final')}
          >
            <Download size={16} />
            <span>导出</span>
          </button>
          {!compact && collapsed && (
            <button type="button" onClick={() => openDirector(false)} aria-label="展开导演会话">
              <PanelRightOpen size={17} />
            </button>
          )}
        </div>
      </header>
      <div className="sw-body">
        <div className="sw-main" inert={compact && sheet}>
          <h2 className="sr-only">镜头</h2>
          <input
            type="file"
            multiple
            hidden
            ref={fileInput}
            aria-label="上传画布素材"
            accept={[...UPLOAD_IMAGE_TYPES, ...UPLOAD_AUDIO_TYPES].join(',')}
            onChange={(e) => {
              void importFiles(Array.from(e.target.files ?? []))
              e.target.value = ''
            }}
          />
          <div
            className="sw-stage"
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('Files')) e.preventDefault()
            }}
            onDrop={(e) => {
              if (e.dataTransfer.files.length) {
                e.preventDefault()
                void importFiles(Array.from(e.dataTransfer.files))
              }
            }}
          >
            <div className="sw-surface" inert={!board || !!note || !!inspected}>
              <StudioCanvas
                {...common}
                media={media}
                selected={selected}
                onPreview={play}
                focus={focus}
                follow={follow}
                onFollow={setFollow}
                onTool={tool}
                actions={{
                  blocked: !canvasOnly,
                  flow: flow.enabled ? openFlow : undefined,
                  visual: flow.visual,
                  creative: !!providers.creative,
                  audioOnly: providers.creative?.audioOnly,
                  inspect,
                  upload: () => fileInput.current?.click(),
                  note: () => {
                    setPage('board')
                    setNote({ key: 'note:' + crypto.randomUUID(), text: '' })
                  },
                }}
              />
              {board && project.status === 'planning' && !hasShots && !media.length && (
                <div className="sw-planning">
                  <PlanningStage project={project} events={view.events} />
                </div>
              )}
              {upload && (
                <output className="sw-upload">
                  {upload}
                  {!uploading.current && (
                    <button type="button" onClick={() => setUpload('')}>
                      关闭
                    </button>
                  )}
                </output>
              )}
            </div>
            {flowRequest && flow.enabled && (
              <StudioFlow
                compact={compact}
                showing={showFlow}
                onDismiss={resetTools}
                auth={auth}
                view={view}
                selected={toolTargets}
                providers={providers}
                onRefresh={refresh}
                onApplied={locate}
                onCreated={(id) => {
                  if (flowRequest.seq !== activeRequest.current) return
                  setShowFlow(false)
                  setFocus((f) => ({ id: assetKey(id), seq: (f?.seq ?? 0) + 1 }))
                }}
                request={flowRequest}
              />
            )}

            {(!board || note || inspected) && (
              <section
                className="sw-inspector"
                role="dialog"
                aria-label={note ? '文字便签' : (inspected?.label ?? labels[page])}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Escape' &&
                    !e.defaultPrevented &&
                    !(e.target as Element).closest('dialog')
                  )
                    setPage('board')
                }}
              >
                <div className="sw-inspector-head">
                  <strong>{note ? '文字便签' : (inspected?.label ?? labels[page])}</strong>
                  <button
                    type="button"
                    aria-label="关闭检查器"
                    title="返回画布"
                    onClick={() => setPage('board')}
                  >
                    <X size={18} />
                  </button>
                </div>
                {note ? (
                  <form
                    className="sw-note"
                    onSubmit={(e) => {
                      e.preventDefault()
                      if (!note.text.trim()) return
                      save(note.key, note.text)
                      locate(note.key)
                    }}
                  >
                    <textarea
                      aria-label="便签内容"
                      value={note.text}
                      maxLength={1200}
                      rows={6}
                      onChange={(e) => setNote({ ...note, text: e.target.value })}
                    />
                    <small>仅保存在当前浏览器标签页。选中后可作为导演参考。</small>
                    <div>
                      {byKey.has(note.key) && (
                        <button
                          type="button"
                          className="st-btn"
                          onClick={() => {
                            save(note.key, '')
                            setSelected([])
                            setNote(null)
                          }}
                        >
                          移除便签
                        </button>
                      )}
                      <button
                        className="st-btn st-btn-primary"
                        type="submit"
                        disabled={!note.text.trim()}
                      >
                        保存到画布
                      </button>
                    </div>
                  </form>
                ) : inspected ? (
                  <MaterialPreview auth={auth} item={inspected} />
                ) : (
                  showStage(page)
                )}
              </section>
            )}
          </div>
          {editing && hasShots && (
            <StudioCut
              {...common}
              editing
              preview={preview}
              onTool={tool}
              onEdit={(v) => {
                setEditing(v)
                if (!v) setPreview(null)
              }}
            />
          )}
          {compact && (
            <button
              type="button"
              ref={mobileToggle}
              className="sw-summon"
              onClick={() => openDirector(false)}
              aria-expanded={sheet}
              aria-label="展开导演会话"
            >
              <Sparkles size={18} />
              导演 Agent
              <span>
                {selected.length ? `已选 ${selected.length} 项 · 告诉导演…` : '告诉导演你的想法…'}
              </span>
              <ChevronUp size={17} />
            </button>
          )}
        </div>
        {compact && sheet && (
          <button
            type="button"
            tabIndex={-1}
            aria-label="关闭导演浮层"
            className="sw-shade"
            onClick={closeDirector}
          />
        )}
        <div
          className="sw-director"
          ref={director}
          tabIndex={-1}
          hidden={!visible}
          role={compact && sheet ? 'dialog' : undefined}
          aria-label="导演工作区"
          aria-modal={compact && sheet ? true : undefined}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !e.defaultPrevented && compact) closeDirector()
          }}
        >
          {!compact && (
            <div
              role="separator"
              aria-label="导演面板宽度"
              aria-orientation="vertical"
              tabIndex={0}
              aria-valuenow={width ?? 360}
              aria-valuemin={308}
              aria-valuemax={550}
              className="sw-size"
              onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
              onPointerMove={pointerResize}
              onDoubleClick={() => setWidth(undefined)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
                  e.preventDefault()
                  setWidth(
                    bound(
                      (director.current?.offsetWidth ?? 360) + (e.key === 'ArrowLeft' ? 20 : -20),
                    ),
                  )
                }
              }}
            />
          )}
          <StudioDirector
            providers={providers}
            onMusic={() => setPage('music')}
            {...common}
            onLocate={locate}
            references={refs}
            missingReference={refs.length + shotIds.length !== selected.length}
            onSelect={(ids) => handleSelect([...ids, ...refs.map((r) => r.key)])}
            onDropReference={(key) => handleSelect(selected.filter((id) => id !== key))}
            onClear={() => handleSelect([])}
            onClose={closeDirector}
            focusSeq={focusSeq}
            toolsEnabled={!!providers.creative}
            audioOnly={providers.creative?.audioOnly}
            visualEnabled={flow.visual}
            onFlow={flow.enabled ? openFlow : undefined}
            briefOpen={page === 'brief'}
            onBrief={() => setPage('brief')}
            onReload={refresh}
          />
        </div>
      </div>
    </div>
  )
}
