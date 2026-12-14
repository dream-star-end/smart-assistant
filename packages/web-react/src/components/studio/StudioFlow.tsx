import { ArrowUpRight, RefreshCw, WandSparkles, X } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { studioApi } from '../../lib/studio/api'
import { tools, type Tool } from '../../lib/studio/creative'
import { type FlowDraft, isFlowAsset } from '../../lib/studio/flow'
import type { ProvidersView, StudioProjectView } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { LazyBoundary } from '../ChunkErrorBoundary'
import { createRetryableLazy } from '../ui/retryableLazy'
import { StudioCreative } from './StudioCreative'
import { StudioFlowComposer } from './StudioFlowComposer'
import { StudioFlowLibrary } from './StudioFlowLibrary'
import './StudioFlow.css'

const FlowSession = createRetryableLazy(() => import('./StudioFlowSession'))

export interface FlowOpen {
  seq: number
  draft?: Partial<FlowDraft>
  showAsset?: string
  tools?: { prompt: string; history?: boolean; kind?: Tool; sourceId?: string; assetId?: string }
}

export function flowStatus(view: StudioProjectView, providers: ProvidersView) {
  const assets = view.assets.filter(isFlowAsset)
  const ids = new Set(assets.map((a) => a.id))
  const takes = view.takes.filter((t) => t.ownerKind === 'bible' && ids.has(t.ownerId))
  const busy = takes.filter((t) => t.status === 'queued' || t.status === 'running').length
  const enabled = providers.kinds.some((k) =>
    k.providers.some(
      (p) => (p.id === 'flow-image' || p.id === 'flow-video') && p.state !== 'disabled',
    ),
  )
  const last = assets.at(-1)
  const latest = last && takes.find((t) => t.ownerId === last.id)
  return {
    count: assets.length,
    visual: enabled || !!assets.length,
    enabled: enabled || !!assets.length || !!providers.creative,
    busy,
    last,
    latest,
  }
}

export function FlowResultLink({
  view,
  onOpen,
}: { view: StudioProjectView; onOpen: (id: string) => void }) {
  const asset = view.assets.filter(isFlowAsset).at(-1)
  if (!asset) return null
  const take = view.takes.find((t) => t.ownerKind === 'bible' && t.ownerId === asset.id)
  const status =
    take?.status === 'succeeded'
      ? '查看结果'
      : take?.status === 'failed'
        ? '生成失败'
        : take?.status === 'canceled'
          ? '已取消'
          : take?.status === 'running'
            ? '生成中'
            : '排队中'
  const shot = view.shots.find((s) => s.id === asset.meta.flow.targetShotId)
  return (
    <button type="button" className="sf-last oc-surface-recessed" onClick={() => onOpen(asset.id)}>
      <WandSparkles size={16} />
      <span>
        <b>Google Flow · {status}</b>
        <small>
          {shot ? `镜头 ${shot.ordinal + 1} · ` : ''}
          {asset.name}
        </small>
      </span>
      <ArrowUpRight size={16} />
    </button>
  )
}

interface Props {
  auth: AuthSession
  view: StudioProjectView
  providers: ProvidersView
  selected: string[]
  compact: boolean
  showing: boolean
  onDismiss: () => void
  request: FlowOpen
  onApplied: (id: string) => void
  onCreated?: (id: string) => void
  onRefresh: () => void
}

export function StudioFlow({
  auth,
  view,
  selected,
  providers,
  request,
  compact,
  showing,
  onDismiss: close,
  onApplied,
  onCreated,
  onRefresh,
}: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [session, setSession] = useState(false)
  useEffect(() => {
    if (!showing) setSession(false)
  }, [showing])
  const [page, setPage] = useState<'create' | 'library' | 'tools'>('create')
  const [toolSeed, setToolSeed] = useState<{ seq: number } & NonNullable<FlowOpen['tools']>>()
  const [highlight, setHighlight] = useState<string | null>(null)
  const [seed, setSeed] = useState<{ seq: number; draft: Partial<FlowDraft> } | null>(null)
  const [catalog, setCatalog] = useState(providers)
  const personalBrowser = catalog.creative && !catalog.creative.pooled
  const [revision, setRevision] = useState(0)
  const [probe, setProbe] = useState<'ready' | 'busy' | 'failed'>('busy')
  const scroll = useRef<HTMLDivElement>(null)

  const tab = useCallback((next: typeof page) => {
    setPage(next)
    if (scroll.current) scroll.current.scrollTop = 0
  }, [])
  const library = useCallback(
    (id: string) => {
      setHighlight(id)
      tab('library')
    },
    [tab],
  )
  const remix = useCallback(
    (draft: Partial<FlowDraft>) => {
      setSeed((s) => ({ seq: (s?.seq ?? 0) + 1, draft }))
      tab('create')
    },
    [tab],
  )
  // Desktop: dock next to the live canvas so a different shot can be selected mid-draft.
  // Narrow screens: let the browser trap focus, without remounting the editor on resize.
  useLayoutEffect(() => {
    const el = dialog.current
    if (!el || !showing) return
    if (compact && typeof el.showModal === 'function') el.showModal()
    else if (typeof el.show === 'function') el.show()
    else el.setAttribute('open', '')
    return () => {
      if (el.close) el.close()
      else el.removeAttribute('open')
    }
  }, [compact, showing])
  useEffect(() => {
    if (!request.seq) return
    if (request.tools) {
      setToolSeed({ seq: request.seq, ...request.tools })
      tab('tools')
    } else if (request.showAsset) library(request.showAsset)
    else if (request.draft) remix(request.draft)
    else tab('create')
    setRevision((r) => r + 1)
  }, [request, library, remix, tab])
  useEffect(() => {
    if (!showing || !revision) return
    let live = true
    const epoch = auth.snapshot().epoch
    const current = () => live && epoch === auth.snapshot().epoch
    setProbe('busy')
    void studioApi
      .providers(auth)
      .then((data) => {
        if (current()) {
          setCatalog(data)
          setProbe('ready')
        }
      })
      .catch(() => {
        if (current()) setProbe('failed')
      })
    return () => {
      live = false
    }
  }, [auth, revision, showing])
  const heading =
    page === 'library'
      ? '图片与视频候选'
      : page === 'tools'
        ? toolSeed?.history
          ? '创作结果'
          : toolSeed?.kind
            ? tools[
                toolSeed.kind === 'voice' && catalog.creative?.sharedEdge ? 'edge' : toolSeed.kind
              ]
            : catalog.creative?.audioOnly
              ? '音乐与配音'
              : '声音与字幕'
        : '生成画面'
  return (
    <dialog
      className="sf-drawer"
      ref={dialog}
      aria-label="画布创作"
      data-docked={!compact}
      onCancel={(event) => {
        event.preventDefault()
        close()
      }}
      onKeyDown={(event) => {
        if (!compact && event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault()
          close()
        }
      }}
    >
      <div className="sf-body">
        <header>
          <WandSparkles size={19} />
          <strong>{heading}</strong>
          {personalBrowser && (
            <button
              type="button"
              aria-pressed={session}
              title={session ? '返回创作' : '管理 Flow 连接，生成时自动恢复'}
              className="sf-session-toggle"
              onClick={() => setSession((v) => !v)}
            >
              {session ? '返回创作' : 'Flow 连接'}
            </button>
          )}
          <button
            type="button"
            aria-label="刷新模型与任务"
            title="刷新模型与任务"
            disabled={probe === 'busy'}
            onClick={() => {
              setRevision((r) => r + 1)
              onRefresh()
            }}
          >
            <RefreshCw size={16} />
          </button>
          <button type="button" aria-label="关闭画布创作" onClick={close}>
            <X size={19} />
          </button>
        </header>
        {showing && session && personalBrowser && (
          <div className="sf-scroll">
            <LazyBoundary fallback={<output>正在连接专用浏览器…</output>}>
              <FlowSession auth={auth} compact={compact} />
            </LazyBoundary>
          </div>
        )}
        <div ref={scroll} className="sf-scroll" hidden={session && !!personalBrowser}>
          {page !== 'library' && probe !== 'ready' && (
            <output className="st-cap">
              {probe === 'busy' ? '正在核对模型与价格…' : '无法核对模型与价格，请点击右上角刷新。'}
            </output>
          )}
          <div hidden={page !== 'create'} inert={probe !== 'ready'}>
            <StudioFlowComposer
              auth={auth}
              view={view}
              selected={selected}
              providers={catalog}
              seed={seed}
              contextual
              onRefresh={onRefresh}
              onSubmitted={(id) => {
                onRefresh()
                if (onCreated) onCreated(id)
                else library(id)
              }}
            />
          </div>
          {catalog.creative && (
            <div hidden={page !== 'tools'} inert={probe !== 'ready'}>
              <StudioCreative
                auth={auth}
                view={view}
                selected={selected}
                cap={catalog.creative}
                seed={toolSeed}
                onCreated={onCreated}
                onRefresh={onRefresh}
                onLocate={(id) => {
                  close()
                  onApplied(id)
                }}
              />
            </div>
          )}
          {showing && page === 'library' && (
            <StudioFlowLibrary
              auth={auth}
              view={view}
              selected={selected}
              highlightId={highlight}
              onRemix={remix}
              onRefresh={onRefresh}
              onApplied={(id) => {
                close()
                onApplied(id)
              }}
            />
          )}
        </div>
      </div>
    </dialog>
  )
}
