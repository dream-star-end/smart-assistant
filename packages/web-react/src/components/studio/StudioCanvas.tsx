import {
  Clapperboard,
  Music,
  Mic,
  Upload,
  Ellipsis,
  Hand,
  LayoutGrid,
  LocateFixed,
  Minus,
  MousePointer2,
  Image as Picture,
  Play,
  Plus,
  Redo2,
  Scan,
  Sparkles,
  Undo2,
} from 'lucide-react'
import {
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { useViewportClass } from '../../hooks/useMdViewport'
import { formatDuration } from '../../lib/studio/format'
import type { ShotCardModel } from '../../lib/studio/model'
import type { StudioProjectView } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { MediaThumb, isVideoTake } from './MediaThumb'
import {
  type Camera,
  type Point,
  type Positions,
  arrange,
  cardHeight,
  cardWidth,
  edit,
  fitCamera,
  intersecting,
  layoutKey,
  locate,
  moveCards,
  readLayout,
  rectangle,
  writeLayout,
  zoomAt,
} from './StudioCanvasLayout'
import { StudioCanvasActions, type CanvasTools } from './StudioCanvasActions'
import { MediaTile, type CanvasMedia } from './StudioCanvasMedia'
import './StudioCanvas.css'

type Props = {
  auth: AuthSession
  view: StudioProjectView
  cards: ShotCardModel[]
  media?: CanvasMedia[]
  actions?: CanvasTools
  selected: string[]
  onSelect: (ids: string[]) => void
  onOpenShot: (id: string) => void
  onPreview: (id: string) => void
  focus: { id: string; seq: number } | null
  follow: boolean
  onFollow: (on: boolean) => void
  onTool: (tool: 'brief' | 'image' | 'voice' | 'music' | 'director') => void
}

const noMedia: CanvasMedia[] = []

const noopSubscribe = () => () => {}
const initialGeneration = () => 0

export function StudioCanvas(props: Props) {
  const { auth, view } = props
  useSyncExternalStore(
    auth.subscribeAccessGeneration ?? noopSubscribe,
    auth.getAccessGeneration ?? initialGeneration,
    initialGeneration,
  )
  const { token, epoch } = auth.snapshot()
  const project = view.project.id
  const storage = layoutKey(token, project)
  // No gesture, history, camera or media state crosses an owner boundary.
  return <Canvas key={JSON.stringify([epoch, project, storage])} {...props} storage={storage} />
}

const Card = memo(function Card({
  auth,
  model,
  pos,
  selected,
  onOpenShot,
  onPreview,
  onPick,
}: Pick<Props, 'auth' | 'onOpenShot' | 'onPreview'> & {
  model: ShotCardModel
  pos: Point
  selected: boolean
  onPick: (id: string, add: boolean) => void
}) {
  const { shot, spec, shown, tone, chip } = model
  const num = String(shot.ordinal + 1).padStart(2, '0')
  const name = spec.title || spec.action || spec.framing || '未命名镜头'
  const label = `镜头 ${num} · ${name}`
  const Icon = shown && !isVideoTake(shown) ? Picture : Clapperboard
  return (
    <div
      className="sc-shot"
      data-shot-id={shot.id}
      data-selected={selected}
      style={{ left: pos.x, top: pos.y, width: cardWidth, height: cardHeight }}
    >
      <div className="sc-caption">
        <Icon size="1.14em" />
        <span className="sc-number">{num}</span>·<span className="sc-title">{name}</span>
      </div>
      <div className="sc-frame">
        <MediaThumb auth={auth} take={shown} className="sc-image">
          {!shown && (
            <span className="sc-empty">
              {spec.action ? (
                <span className="sc-scene-copy">
                  {spec.framing && <b>{spec.framing}</b>}
                  <span>{spec.action}</span>
                </span>
              ) : (
                <><Picture size="1.8em" />暂无画面</>
              )}
            </span>
          )}
        </MediaThumb>
        <span className="sc-chip" data-tone={tone}>
          {chip}
        </span>
        <span className="sc-time">{formatDuration(model.seconds)}</span>
        {selected && [0, 1, 2, 3].map((i) => <i key={i} className="sc-corner" />)}
      </div>
      <button
        type="button"
        className="sc-hit"
        aria-label={`${label}，${chip}`}
        title={label}
        aria-pressed={selected}
        onClick={(e) => {
          // Physical pointers are resolved on pointerup, including drag suppression.
          if (e.detail === 0) onPick(shot.id, e.shiftKey || e.metaKey || e.ctrlKey)
        }}
      />
      <button
        type="button"
        className="sc-review"
        data-action=""
        title="审阅镜头"
        aria-label={`审阅镜头 ${num}`}
        onClick={() => onOpenShot(shot.id)}
      >
        <Ellipsis size="1.3em" />
      </button>
      {shown && (
        <button
          type="button"
          data-action=""
          className="sc-play"
          title="从此镜头预览"
          aria-label={`从镜头 ${num} 预览`}
          onClick={() => onPreview(shot.id)}
        >
          <Play size="50%" fill="currentColor" />
        </button>
      )}
    </div>
  )
})

// Camera-only updates change the world transform, not the cards or their selection.
const CanvasItems = memo(function CanvasItems({
  auth,
  cards,
  media,
  positions,
  draft,
  selected,
  onOpenShot,
  onPreview,
  onPick,
}: Pick<Props, 'auth' | 'cards' | 'selected' | 'onOpenShot' | 'onPreview'> & {
  media: CanvasMedia[]
  positions: Positions
  draft: Positions | null
  onPick: (id: string, add: boolean) => void
}) {
  const chosen = new Set(selected)
  const pos = (id: string) => draft?.get(id) ?? positions.get(id)!
  return (
    <>
      {media.map((item) => (
        <MediaTile
          key={item.key}
          item={item}
          auth={auth}
          pos={pos(item.key)}
          selected={chosen.has(item.key)}
          onPick={onPick}
        />
      ))}
      {cards.map((model) => (
        <Card
          key={model.shot.id}
          auth={auth}
          model={model}
          pos={pos(model.shot.id)}
          selected={chosen.has(model.shot.id)}
          onOpenShot={onOpenShot}
          onPreview={onPreview}
          onPick={onPick}
        />
      ))}
    </>
  )
})

type Drag = {
  kind: 'pan' | 'box' | 'card' | 'pinch'
  start: Point
  cam: Camera
  id?: string
  add: boolean
  original: string[]
  base: Positions
  moved: boolean
  distance?: number
  draft?: Positions
  selection?: string[]
}

function pair(points: Map<number, Point>) {
  const [a, b] = points.values()
  return {
    center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
  }
}

function local(el: HTMLElement, event: { clientX: number; clientY: number }) {
  const r = el.getBoundingClientRect()
  return { x: event.clientX - r.left, y: event.clientY - r.top }
}

function pick(ids: string[], id: string, add: boolean) {
  if (!add) return [id]
  return ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]
}

function Canvas({
  auth,
  cards,
  actions,
  media = noMedia,
  view,
  storage,
  selected,
  onSelect,
  onOpenShot,
  onPreview,
  focus,
  follow,
  onFollow,
  onTool,
}: Props & { storage: string | null }) {
  const root = useRef<HTMLElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const [bounds, setBounds] = useState({ width: 0, height: 0 })
  const narrow = useViewportClass() === 'compact'
  const size = useMemo(
    () => ({
      ...bounds,
      compact: narrow || bounds.width < 640 || bounds.height < 430,
    }),
    [bounds, narrow],
  )
  const [history, commit] = useReducer(edit, storage, (key) => ({
    past: [],
    present: readLayout(key),
    future: [],
  }))
  const saved = useRef(history.present)
  useEffect(() => {
    if (saved.current === history.present) return
    saved.current = history.present
    writeLayout(storage, history.present)
  }, [storage, history.present])

  const ids = useMemo(() => {
    // Keep unplaced candidates adjacent to their source in the automatic layout.
    const ordered: string[] = []
    const originals = new Set(cards.map((c) => c.shot.id))
    const groups = new Map<string, string[]>()
    for (const item of media) {
      const parent = item.shot && originals.has(item.shot) ? item.shot : ''
      const group = groups.get(parent) ?? []
      group.push(item.key)
      groups.set(parent, group)
    }
    for (const id of originals) ordered.push(id, ...(groups.get(id) ?? []))
    return ordered.concat(groups.get('') ?? [])
  }, [cards, media])
  const positions = useMemo(() => arrange(ids, size, history.present), [ids, size, history.present])
  const fit = useMemo(() => fitCamera(positions, size), [positions, size])
  const [camera, setCamera] = useState<Camera | null>(null)
  const cam = camera ?? fit
  const [draft, setDraft] = useState<Positions | null>(null)
  const [box, setBox] = useState<ReturnType<typeof rectangle> | null>(null)
  const [picking, setPicking] = useState<string[] | null>(null)
  const [hand, setHand] = useState(false)
  const [space, setSpace] = useState(false)
  const [grabbing, setGrabbing] = useState(false)
  const [more, setMore] = useState<Point | null>(null)
  useEffect(() => {
    if (actions?.blocked) setMore(null)
  }, [actions?.blocked])
  const gesture = useRef<Drag | null>(null)
  const pointers = useRef(new Map<number, Point>())
  const handled = useRef<Props['focus']>(null)
  // Only a director-owned view tracks a card across canvas resizes. A manual
  // camera has its own anchor and must not replay the last director command.
  const tracked = useRef<{ size: typeof size; selection?: string } | null>(null)
  const onPick = useCallback(
    (id: string, add: boolean) => onSelect(pick(selected, id, add)),
    [selected, onSelect],
  )
  const selectionKey = useMemo(() => selected.join(':'), [selected])

  const cancel = useCallback(() => {
    gesture.current = null
    pointers.current.clear()
    setDraft(null)
    setPicking(null)
    setBox(null)
    setGrabbing(false)
    setSpace(false)
  }, [])

  useLayoutEffect(() => {
    const el = root.current!
    const measure = () => {
      const { width, height } = el.getBoundingClientRect()
      if (!width || !height) return
      setBounds((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height },
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    window.addEventListener('blur', cancel)
    return () => {
      observer.disconnect()
      window.removeEventListener('blur', cancel)
    }
  }, [cancel])

  // A fresh seq is a command even for the same shot or with follow disabled.
  // Wait for both container measurement and the shot to arrive, never recenter on a refresh.
  useLayoutEffect(() => {
    if (!focus) {
      handled.current = null
      tracked.current = null
      return
    }
    const sameRequest = handled.current?.seq === focus.seq && handled.current.id === focus.id
    if (sameRequest && (!tracked.current || tracked.current.size === size)) return
    if (!size.width || !size.height) return
    const point = positions.get(focus.id)
    if (sameRequest && (!point || tracked.current?.selection !== selected[0])) {
      // The old target is gone or the user picked another card. Fit the new
      // layout rather than pulling them back to the previous selection.
      tracked.current = null
      setCamera(null)
      return
    }
    if (!point) return
    handled.current = focus
    tracked.current = { size, selection: selected[0] }
    cancel()
    setCamera(locate(point, size))
  }, [focus, positions, size, selected, cancel])

  const manual = useCallback(() => {
    tracked.current = null
    if (follow) onFollow(false)
  }, [follow, onFollow])

  const zoom = useCallback(
    (factor: number | null, p = { x: size.width / 2, y: size.height / 2 }) => {
      manual()
      setCamera((old) => zoomAt(old ?? fit, p, p, factor ? (old ?? fit).k * factor : 1, fit.k))
    },
    [manual, size, fit],
  )

  useEffect(() => {
    const el = viewport.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      if (gesture.current || !e.deltaY) return
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? size.height : 1)
      zoom(Math.exp(-Math.min(150, Math.max(-150, delta)) * 0.002), local(el, e))
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [zoom, size.height])

  function pointerDown(e: PointerEvent<HTMLDivElement>) {
    const target = e.target as HTMLElement
    if (e.button > 1 || target.closest('[data-action]') || pointers.current.size >= 2) return
    e.preventDefault()
    setMore(null)
    root.current?.focus({ preventScroll: true })
    const p = local(e.currentTarget, e)
    pointers.current.set(e.pointerId, p)
    target.setPointerCapture?.(e.pointerId)
    if (pointers.current.size === 2) {
      const { center, distance } = pair(pointers.current)
      setDraft(null)
      setBox(null)
      setPicking(null)
      gesture.current = {
        kind: 'pinch',
        start: center,
        distance,
        cam,
        moved: false,
        original: selected,
        add: false,
        base: positions,
      }
      return
    }
    const id = target.closest<HTMLElement>('[data-shot-id]')?.dataset.shotId
    const pan = hand || space || e.button === 1 || (!id && e.pointerType === 'touch')
    const add = e.shiftKey || e.metaKey || e.ctrlKey
    gesture.current = {
      kind: pan ? 'pan' : id ? 'card' : 'box',
      start: p,
      id,
      add,
      original: selected,
      base: positions,
      cam,
      moved: false,
    }
    if (pan) setGrabbing(true)
  }

  function pointerMove(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current
    if (!g || !pointers.current.has(e.pointerId)) return
    const p = local(e.currentTarget, e)
    pointers.current.set(e.pointerId, p)
    const dx = p.x - g.start.x
    const dy = p.y - g.start.y
    if (!g.moved) {
      if (g.kind !== 'pinch' && Math.hypot(dx, dy) < 4) return
      g.moved = true
      manual()
    }
    if (g.kind === 'pinch') {
      const { center, distance } = pair(pointers.current)
      setCamera(zoomAt(g.cam, g.start, center, (g.cam.k * distance) / g.distance!, fit.k))
    } else if (g.kind === 'pan') {
      setCamera({ x: g.cam.x + dx, y: g.cam.y + dy, k: g.cam.k })
    } else if (g.kind === 'card' && g.id) {
      if (!g.selection) {
        g.selection = g.original.includes(g.id) ? g.original : pick(g.original, g.id, g.add)
        setPicking(g.selection)
      }
      g.draft = moveCards(g.base, g.selection, { x: dx / g.cam.k, y: dy / g.cam.k })
      setDraft(g.draft)
    } else {
      const rect = rectangle(g.start, p)
      const hits = intersecting(g.base, g.cam, rect)
      g.selection = g.add ? [...new Set([...g.original, ...hits])] : hits
      setBox(rect)
      setPicking(g.selection)
    }
  }

  function pointerUp(e: PointerEvent<HTMLDivElement>) {
    const g = gesture.current
    if (!g || !pointers.current.delete(e.pointerId)) return
    if (g.kind === 'pinch' && pointers.current.size) {
      gesture.current = {
        ...g,
        kind: 'pan',
        start: [...pointers.current.values()][0],
        cam,
        moved: true,
      }
      return
    }
    if (g.draft) {
      commit(g.draft)
      setCamera(g.cam)
    }
    if (g.selection) onSelect(g.selection.filter((id) => positions.has(id)))
    else if (!g.moved) {
      if (g.kind === 'card' && g.id && positions.has(g.id)) onSelect(pick(g.original, g.id, g.add))
      else if (!g.id && !g.add && !hand && !space) onSelect([])
    }
    cancel()
  }

  function fitAll() {
    manual()
    cancel()
    setCamera(null)
  }

  function change(action: 'undo' | 'redo' | null) {
    if (action === 'undo' && !history.past.length) return
    if (action === 'redo' && !history.future.length) return
    fitAll()
    commit(action)
  }

  function keyDown(e: KeyboardEvent<HTMLElement>) {
    if (e.nativeEvent.isComposing || e.altKey) return
    const key = e.key.toLowerCase()
    if (key === 'escape') {
      if (more) setMore(null)
      else if (gesture.current) cancel()
      else onSelect([])
    } else if (e.ctrlKey || e.metaKey) {
      if (key === 'a') onSelect(ids)
      else if (key === 'z') change(e.shiftKey ? 'redo' : 'undo')
      else if (key === 'y') change('redo')
      else return
    } else if (key === 'v') setHand(false)
    else if (key === 'h') setHand(true)
    else if (key === 'f') fitAll()
    else if (key === '=' || key === '+') zoom(1.2)
    else if (key === '-') zoom(1 / 1.2)
    else if (key === '0') zoom(null)
    else if (key === ' ' && e.target === root.current) setSpace(true)
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  const dots = Math.min(38, Math.max(13, 21 * cam.k))
  const compact = size.compact
  const undo = (
    <>
      <button
        type="button"
        aria-label="撤销"
        title="撤销布局 · Ctrl Z"
        disabled={!history.past.length}
        onClick={() => change('undo')}
      >
        <Undo2 />
      </button>
      <button
        type="button"
        aria-label="重做"
        title="重做布局 · Ctrl Shift Z"
        disabled={!history.future.length}
        onClick={() => change('redo')}
      >
        <Redo2 />
      </button>
    </>
  )
  const arrangeButton = (
    <button
      type="button"
      aria-label="自动整理"
      title="按镜头顺序自动整理"
      onClick={() => change(null)}
    >
      <LayoutGrid />
    </button>
  )
  return (
    <section
      className="sc-canvas"
      ref={root}
      aria-label="镜头画布"
      tabIndex={-1}
      data-compact={compact}
      onKeyDown={keyDown}
      onKeyUp={(e) => {
        if (e.key === ' ') setSpace(false)
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          setSpace(false)
          setMore(null)
        }
      }}
    >
      <div
        className="sc-viewport"
        ref={viewport}
        data-testid="studio-canvas"
        data-hand={hand || space}
        data-grabbing={grabbing}
        style={{
          backgroundPosition: `${cam.x}px ${cam.y}px`,
          backgroundSize: `${dots}px ${dots}px`,
        }}
        onPointerDown={pointerDown}
        onPointerMove={pointerMove}
        onPointerUp={pointerUp}
        onPointerCancel={cancel}
        onLostPointerCapture={(e) => {
          if (pointers.current.has(e.pointerId)) cancel()
        }}
        onDoubleClick={(e) => {
          const target = e.target as HTMLElement
          if (target.closest('[data-action]') || hand) return
          const id = target.closest<HTMLElement>('[data-shot-id]')?.dataset.shotId
          const item = media.find((m) => m.key === id)
          if (item) actions?.inspect?.(item)
          else if (id) onPreview(id)
          else {
            onSelect([])
            setMore(local(e.currentTarget, e))
          }
        }}
      >
        <div
          className="sc-world"
          style={
            {
              transform: `translate(${cam.x}px, ${cam.y}px) scale(${cam.k})`,
              '--sc-ui': Math.max(0.86, Math.min(1.64, 1 / cam.k)),
            } as CSSProperties
          }
        >
          <CanvasItems
            auth={auth}
            cards={cards}
            media={media}
            positions={positions}
            draft={draft}
            selected={picking ?? selected}
            onOpenShot={onOpenShot}
            onPreview={onPreview}
            onPick={onPick}
          />
        </div>
        {box && <div className="sc-box" style={box} />}
      </div>
      {!ids.length && !more && view.project.status !== 'planning' && (
        <div className="sc-intro">
          <Sparkles size={28} />
          <strong>从一张空白画布开始</strong>
          <span>
            {compact
              ? '点 ＋ 添加素材，或告诉导演你的想法'
              : '双击空白处添加，或将图片、音频拖到这里'}
          </span>
          <div className="sc-quick">
            {actions?.flow && actions.visual !== false && (
              <>
                <button type="button" onClick={() => actions.flow?.({draft:{mode:'t2i', sources:[]}})}>
                  <Picture size={18} />生成图片
                </button>
                <button type="button" onClick={() => actions.flow?.({draft:{mode:'t2v', sources:[]}})}>
                  <Clapperboard size={18} />生成视频
                </button>
              </>
            )}
            {actions?.creative && actions.flow && (
              <>
                <button type="button" onClick={() => actions.flow?.({tools:{kind:'music',prompt:''}})}>
                  <Music size={18} />原创音乐
                </button>
                <button type="button" onClick={() => actions.flow?.({tools:{kind:'voice',prompt:''}})}>
                  <Mic size={18} />生成配音
                </button>
              </>
            )}
            {actions?.upload && <button type="button" onClick={actions.upload}>
              <Upload size={18} />导入素材
            </button>}
          </div>
          <button type="button" onClick={() => onTool('director')}>
            告诉导演你的想法
          </button>
        </div>
      )}
      <div className="sc-heading">
        {undo}
        {arrangeButton}
      </div>
      <button
        type="button"
        className="sc-panel oc-surface-glass sc-follow"
        title="自动跟随导演处理的镜头，手动移动退出"
        aria-label="跟随导演"
        aria-pressed={follow}
        onClick={() => onFollow(!follow)}
      >
        <LocateFixed />
        {!compact && '跟随导演'}
        <span />
      </button>
      <div className="sc-panel oc-surface-glass sc-zoom">
        <button type="button" title="缩小" aria-label="缩小" onClick={() => zoom(1 / 1.2)}>
          <Minus />
        </button>
        <button
          type="button"
          title="缩放到 100%"
          aria-label="缩放到 100%"
          onClick={() => zoom(null)}
        >
          {Math.round(cam.k * 100)}%
        </button>
        <button type="button" title="放大" aria-label="放大" onClick={() => zoom(1.2)}>
          <Plus />
        </button>
        <i />
        <button type="button" title="适应画布 · F" aria-label="适应画布" onClick={fitAll}>
          <Scan />
        </button>
      </div>
      <div className="sc-panel oc-surface-glass sc-dock">
        <button
          type="button"
          title="添加素材 · 双击空白处"
          aria-label="添加素材"
          className="sc-plus"
          aria-expanded={!!more}
          onClick={() => {
            if (more) setMore(null)
            else {
              onSelect([])
              setMore({ x: 14, y: size.height - 410 })
            }
          }}
        >
          <Plus />
        </button>
        <button
          type="button"
          title="选择 / 框选 · V"
          aria-label="选择 / 框选"
          aria-pressed={!hand}
          onClick={() => setHand(false)}
        >
          <MousePointer2 fill="currentColor" />
        </button>
        <button
          type="button"
          title="移动画布 · H"
          aria-label="移动画布"
          aria-pressed={hand}
          onClick={() => setHand(true)}
        >
          <Hand />
        </button>
      </div>
      {!draft && !box && !grabbing && (
        <StudioCanvasActions
          key={selectionKey + (more ? 'add' : '')}
          {...actions}
          media={media}
          cards={cards}
          menu={more}
          close={() => setMore(null)}
          selected={selected}
          onSelect={onSelect}
          onOpenShot={onOpenShot}
          camera={cam}
          at={positions.get(selected[0])}
          size={size}
          onTool={onTool}
        />
      )}
    </section>
  )
}
