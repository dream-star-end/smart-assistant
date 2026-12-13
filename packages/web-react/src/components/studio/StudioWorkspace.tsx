// A single project owner survives view changes and push refreshes. Only the URL-addressable
// tool in the centre changes; the director is never torn down by navigation or collapse.
import {
  AudioLines,
  ChevronUp,
  Clapperboard,
  Coins,
  Download,
  FileText,
  GalleryThumbnails,
  Images,
  LayoutDashboard,
  MessageSquare,
  Mic,
  Moon,
  MousePointer2,
  PanelRightOpen,
  Play,
  Sparkles,
  Sun,
  Video,
  WandSparkles,
} from 'lucide-react'
import {
  Activity,
  type CSSProperties,
  type PointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'

import { useViewportClass } from '../../hooks/useMdViewport'
import { budgetPercent, formatCredits, formatDuration } from '../../lib/studio/format'
import { type ShotCardModel, shotCard } from '../../lib/studio/model'
import { type StudioPage, type StudioRoute, studioHref } from '../../lib/studio/path'
import { STAGE_ORDER, workStage } from '../../lib/studio/stage'
import type { ProvidersView, StudioProject, StudioProjectView } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { MediaThumb } from './MediaThumb'
import { StudioCanvas } from './StudioCanvas'
import { StudioCut } from './StudioCut'
import { StudioDirector } from './StudioDirector'
import { type FlowOpen, StudioFlow, flowStatus } from './StudioFlow'
import { BriefPage } from './pages/Brief'
import { FinalPage } from './pages/Final'
import { ImageStudioPage } from './pages/ImageStudio'
import { MusicPage } from './pages/Music'
import { ReviewPage } from './pages/Review'
import { VoicePage } from './pages/Voice'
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
type Mode = 'canvas' | 'list' | 'cut'
type Request = { id: string; seq: number }
const modes = [
  ['canvas', '画布', LayoutDashboard],
  ['list', '分镜', Clapperboard],
  ['cut', '剪辑', GalleryThumbnails],
] as const
const steps = [
  ['brief', '需求', FileText],
  ['image', '设定', Images],
  ['board', '镜头', Video],
  ['voice', '配音', Mic],
  ['music', '音乐', AudioLines],
  ['final', '成片', Clapperboard],
] as const
const bound = (n: number) => Math.min(550, Math.max(308, n))

export function StudioWorkspace(props: Props) {
  const { view, auth, projectId, page, navigate, onEdit, refresh, providers } = props
  const { project } = view
  const size = useViewportClass()
  const compact = size === 'compact' || size === 'medium'
  const [showFlow, setShowFlow] = useState(false)
  const [flowRequest, setFlowRequest] = useState<FlowOpen | null>(null)
  const flow = useMemo(() => flowStatus(view, providers), [view, providers])
  const [mode, setMode] = useState<Mode>('canvas')
  const [collapsed, setCollapsed] = useState(false)
  const [sheet, setSheet] = useState(false)
  const [width, setWidth] = useState<number>()
  const [focusSeq, setFocusSeq] = useState(0)
  const [focus, setFocus] = useState<Request | null>(null)
  const [preview, setPreview] = useState<Request | null>(null)
  const [follow, setFollow] = useState(false)
  const [selected, setSelected] = useState<string[]>(() => (props.shot ? [props.shot] : []))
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
  const at =
    project.status === 'done'
      ? steps.length
      : project.status === 'failed' || project.status === 'canceled'
        ? -1
        : STAGE_ORDER.indexOf(stage)
  const pct = budgetPercent(project.spentCredits, project.reservedCredits, project.budgetCredits)
  const visible = compact ? sheet : !collapsed
  const board = page === 'board'
  const setPage = (p: StudioPage, shot?: string) => {
    onEdit()
    setSheet(false)
    if (p !== 'board') setPreview(null)
    if (p !== page || props.shot !== shot)
      navigate({ kind: 'project', id: projectId, page: p, ...(shot ? { shot } : {}) })
  }
  const setView = (m: Mode) => {
    setMode(m)
    if (m !== 'cut') setPreview(null)
    setPage('board')
  }
  const review = (id: string) => {
    setSelected([id])
    setPage('review', id)
  }
  const locate = (id: string) => {
    if (!cards.some((c) => c.shot.id === id)) return
    setView('canvas')
    setSelected([id])
    setFocus((last) => ({ id, seq: (last?.seq ?? 0) + 1 }))
  }
  const play = (id: string) => {
    setView('cut')
    setPreview((last) => ({ id, seq: (last?.seq ?? 0) + 1 }))
  }
  const openDirector = (focusInput: boolean) => {
    setShowFlow(false)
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
    onEdit()
    setShowFlow(true)
    setFlowRequest((last) => ({ seq: (last?.seq ?? 0) + 1, ...options }))
  }
  const pointerResize = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
    const right = director.current?.getBoundingClientRect().right
    if (right) setWidth(bound(right - event.clientX))
  }
  useEffect(() => {
    if (page === 'review' && props.shot) setSelected([props.shot])
    if (!board) setPreview(null)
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
    if (!follow || !board || mode !== 'canvas' || prev === cards) return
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
  }, [cards, follow, board, mode])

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
  const common = { auth, view, cards, selected, onSelect: handleSelect, onOpenShot: review }
  return (
    <div
      className="sw-shell"
      data-tool={page}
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
          <b title={project.title}>{project.title || '未命名影片'}</b>
        </div>
        <fieldset aria-label="创作视图" className="sw-modes oc-surface-recessed">
          {modes.map(([m, label, Icon]) => (
            <button
              type="button"
              key={m}
              aria-label={label}
              title={label}
              aria-pressed={board && mode === m}
              disabled={m === 'cut' && !hasShots}
              onClick={() => setView(m)}
            >
              <Icon size={16} />
              <span>{label}</span>
            </button>
          ))}
        </fieldset>
        <div className="sw-buttons">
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
          {!compact && (collapsed || (showFlow && flow.enabled)) && (
            <button type="button" onClick={() => openDirector(false)} aria-label="展开导演会话">
              <PanelRightOpen size={17} />
            </button>
          )}
        </div>
      </header>
      <div className="sw-body">
        <div className="sw-main" inert={compact && sheet}>
          <div className="sw-strip">
            <nav className="st-steps sw-steps" aria-label="制作步骤">
              {steps.map(([p, label, Icon], i) => (
                <a
                  key={p}
                  href={studioHref({ kind: 'project', id: projectId, page: p })}
                  data-step={i === at ? 'now' : i < at ? 'done' : undefined}
                  aria-current={
                    page === p || (p === 'board' && page === 'review') ? 'page' : undefined
                  }
                  onClick={(e) => {
                    e.preventDefault()
                    setPage(p)
                  }}
                >
                  <Icon size={14} />
                  {label}
                  {i === at && <span className="sr-only">（进行中）</span>}
                </a>
              ))}
            </nav>
            {flow.enabled && (
              <button
                type="button"
                className="sw-flow"
                aria-label="打开 Google Flow"
                title={
                  providers.creative
                    ? 'Flow · 图片、视频、声音、字幕与超分'
                    : 'Google Flow · 图片与视频'
                }
                onClick={() => openFlow()}
              >
                <WandSparkles size={15} /> Flow
                {flow.busy > 0 && <small>{flow.busy} 进行中</small>}
              </button>
            )}
            <button
              type="button"
              className="sw-budget"
              onClick={() => setPage('brief')}
              data-warn={pct >= 85}
              title={`已花费 ${formatCredits(project.spentCredits)} · 预留 ${formatCredits(project.reservedCredits)} · 预算 ${formatCredits(project.budgetCredits)}`}
            >
              <Coins size={14} />
              {formatCredits(project.spentCredits)} / {formatCredits(project.budgetCredits)}
            </button>
            <a href="/" className="sw-chatlink" title="回到对话" aria-label="回到对话">
              <MessageSquare size={15} />
            </a>
          </div>
          {/* Keep layout, camera and undo history through review and the other centre tools. */}
          {hasShots && (
            <Activity mode={board && mode === 'canvas' ? 'visible' : 'hidden'}>
              <div className="sw-stage">
                <StudioCanvas
                  {...common}
                  onPreview={play}
                  focus={focus}
                  follow={follow}
                  onFollow={setFollow}
                  onTool={tool}
                />
              </div>
            </Activity>
          )}
          {board ? (
            <>
              <h2 className="sr-only">镜头</h2>
              {!hasShots ? (
                <div className="sw-blank">
                  <Clapperboard size={32} />
                  <h3>{project.status === 'planning' ? '导演正在拆分镜头' : '还没有镜头'}</h3>
                  <p>在需求里确定创意、时长与预算。分镜准备好后会出现在这里。</p>
                  <button
                    className="st-btn st-btn-primary"
                    type="button"
                    onClick={() => setPage('brief')}
                  >
                    查看影片需求
                  </button>
                </div>
              ) : (
                <>
                  {mode === 'list' && (
                    <Storyboard
                      {...common}
                      onPreview={play}
                      onDirect={(id) => {
                        setSelected([id])
                        openDirector(true)
                      }}
                    />
                  )}
                  <StudioCut
                    {...common}
                    editing={mode === 'cut'}
                    preview={preview}
                    onTool={tool}
                    onEdit={(editing) => setView(editing ? 'cut' : 'canvas')}
                  />
                </>
              )}
            </>
          ) : (
            showStage(page)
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
                {selected.length ? `已选 ${selected.length} 镜 · 告诉导演…` : '告诉导演你的想法…'}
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
          hidden={!visible || (!compact && showFlow && flow.enabled)}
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
            {...common}
            onLocate={locate}
            onClose={closeDirector}
            focusSeq={focusSeq}
            toolsEnabled={!!providers.creative}
            onFlow={flow.enabled ? openFlow : undefined}
            briefOpen={page === 'brief'}
            onBrief={() => setPage('brief')}
            onReload={refresh}
          />
        </div>
        {flowRequest && flow.enabled && (
          <StudioFlow
            compact={compact}
            showing={showFlow}
            onDismiss={() => setShowFlow(false)}
            auth={auth}
            view={view}
            selected={selected}
            providers={providers}
            onRefresh={refresh}
            onApplied={locate}
            request={flowRequest}
          />
        )}
      </div>
    </div>
  )
}

function Storyboard({
  auth,
  cards,
  selected,
  onSelect,
  onOpenShot,
  onPreview,
  onDirect,
}: {
  auth: AuthSession
  cards: ShotCardModel[]
  selected: string[]
  onSelect: (ids: string[]) => void
  onOpenShot: (id: string) => void
  onPreview: (id: string) => void
  onDirect: (id: string) => void
}) {
  return (
    <section className="sw-list" aria-label="分镜脚本">
      <div className="sw-list-title">
        <h3>分镜脚本</h3>
        <span>{cards.length} 镜</span>
      </div>
      {cards.map(({ shot, spec, seconds, shown, chip }) => {
        const id = shot.id
        return (
          <article key={id} data-active={selected.includes(id)} className="sw-row oc-surface-card">
            <button
              type="button"
              className="sw-thumb"
              aria-label={`预览镜头 ${shot.ordinal + 1}`}
              onClick={() => onPreview(id)}
            >
              <MediaThumb auth={auth} take={shown}>
                <Play size={18} />
              </MediaThumb>
            </button>
            <button
              type="button"
              className="sw-script"
              aria-pressed={selected.includes(id)}
              onClick={(e) =>
                onSelect(
                  e.shiftKey
                    ? selected.includes(id)
                      ? selected.filter((x) => x !== id)
                      : [...selected, id]
                    : [id],
                )
              }
            >
              <b>
                {String(shot.ordinal + 1).padStart(2, '0')} ·{' '}
                {spec.title || spec.framing || '未命名镜头'}
              </b>
              {spec.action && <span>{spec.action}</span>}
              <small>
                {[spec.framing, formatDuration(seconds), chip].filter(Boolean).join(' · ')}
              </small>
            </button>
            <div className="sw-list-actions">
              <button type="button" className="st-btn st-btn-sm" onClick={() => onOpenShot(id)}>
                <MousePointer2 />
                审阅
              </button>
              <button type="button" className="st-btn st-btn-sm" onClick={() => onDirect(id)}>
                <Sparkles />
                交给导演
              </button>
            </div>
          </article>
        )
      })}
    </section>
  )
}
