import {
  Check,
  CircleAlert,
  Clock,
  Download,
  FileCode2,
  Film,
  Image as ImageIcon,
  Layers,
  Loader2,
  RotateCcw,
  ScanEye,
  Sparkles,
  Video,
  X,
} from 'lucide-react'
import {
  type ReactElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import { StudioApiError, studioApi, studioErrorText } from '../../lib/studio/api'
import {
  type FlowAsset,
  type FlowDraft,
  type FlowMode,
  type FlowOutputFile,
  isFlowAsset,
} from '../../lib/studio/flow'
import { formatAgo, formatCredits, formatDuration } from '../../lib/studio/format'
import { shotLabel } from '../../lib/studio/model'
import type {
  StudioProjectView,
  StudioShot,
  StudioStatus,
  StudioTake,
} from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { StudioDialog } from './Dialog'
import {
  FlowLayersInspector,
  FlowLayersThumbStrip,
  useSafeFlowMediaUrl,
} from './StudioFlowLayersPreview'
import './StudioFlowLibrary.css'

export interface StudioFlowLibraryProps {
  auth: AuthSession
  view: StudioProjectView
  selected: string[]
  highlightId: string | null
  onRemix: (draft: Partial<FlowDraft>) => void
  onApplied: (shotId: string) => void
  onRefresh: () => void
}

type FlowKindFilter = 'all' | 'image' | 'video'

interface FlowItem {
  asset: FlowAsset
  take: StudioTake | null
  isVideo: boolean
  status: StudioTake['status']
  blobSha: string | null
  createdMs: number
}

const MODE_LABEL: Record<FlowMode, string> = {
  t2i: '文生图',
  i2i: '图生图',
  layers: 'RGBA 图层',
  svg: '分层 SVG',
  t2v: '文生视频',
  i2v: '图生视频',
  r2v: '参考生视频',
}

const STATUS_META: Record<StudioTake['status'], { label: string; chipClass: string }> = {
  queued: { label: '排队中', chipClass: 'st-chip' },
  running: { label: '生成中', chipClass: 'st-chip st-chip-agent' },
  succeeded: { label: '已完成', chipClass: 'st-chip st-chip-ok' },
  failed: { label: '生成失败', chipClass: 'st-chip st-chip-bad' },
  canceled: { label: '已取消', chipClass: 'st-chip' },
}

export const APPLY_FORBIDDEN_STATUSES: ReadonlySet<StudioStatus> = new Set([
  'draft',
  'planning',
  'composing',
  'done',
  'failed',
  'canceled',
])

export function isFlowVideoMode(mode: FlowMode): boolean {
  return mode === 't2v' || mode === 'i2v' || mode === 'r2v'
}

function applyBlockedReason(status: StudioStatus, shotCount: number): string | null {
  switch (status) {
    case 'draft':
      return '项目尚未开拍（草稿阶段），暂不能采用到镜头'
    case 'planning':
      return '分镜规划中，暂不能采用到镜头'
    case 'composing':
      return '成片合成中，暂不能采用到镜头'
    case 'done':
    case 'failed':
    case 'canceled':
      return '项目已结束，不能再采用到镜头'
    default:
      return shotCount === 0 ? '项目暂无镜头，无法采用' : null
  }
}

function latestFlowTakes(takes: StudioTake[]) {
  const byAsset = new Map<string, StudioTake>()
  for (const take of takes) {
    if (take.ownerKind !== 'bible') continue
    const best = byAsset.get(take.ownerId)
    if (
      !best ||
      take.version > best.version ||
      (take.version === best.version &&
        (Date.parse(take.createdAt) || 0) > (Date.parse(best.createdAt) || 0))
    ) {
      byAsset.set(take.ownerId, take)
    }
  }
  return byAsset
}

function flowFailureText(code: string | null): string {
  if (!code) return '生成未完成，请稍后重试'
  const translated = studioErrorText(new StudioApiError(400, code, ''))
  return translated || '生成失败，请稍后重试'
}

function formatItemCost(item: FlowItem): string {
  const { take, status, asset } = item
  const raw = take ? Number(take.costCredits) : Number.NaN
  if (Number.isFinite(raw) && raw > 0) return `${formatCredits(raw)} 积分`
  if (status === 'queued' || status === 'running') {
    const cap = asset.meta.flow.maxCredits
    return Number.isFinite(cap) && cap > 0 ? `预估 ≤${formatCredits(cap)} 积分` : '计费中'
  }
  if (status === 'failed' || status === 'canceled') return '未扣费'
  return '0 积分'
}

function fileExtension(item: FlowItem): string {
  const mime = item.asset.meta.mime?.toLowerCase()
  if (mime === 'image/svg+xml') return 'svg'
  if (mime === 'image/jpeg' || mime === 'image/jpg') return 'jpg'
  if (mime === 'image/webp') return 'webp'
  if (mime === 'image/png') return 'png'
  if (mime === 'video/webm') return 'webm'
  if (mime === 'video/mp4') return 'mp4'
  return item.isVideo ? 'mp4' : 'png'
}

function itemOutputs(item: FlowItem): FlowOutputFile[] {
  const raw = item.asset.meta.outputs
  if (Array.isArray(raw) && raw.length > 0) return raw
  return []
}

function isSvgPrimary(item: FlowItem): boolean {
  return item.asset.meta.mime?.toLowerCase() === 'image/svg+xml'
}

function downloadFileName(item: FlowItem): string {
  const shortId = item.asset.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'asset'
  return `flow-${item.asset.meta.flow.mode}-${shortId}.${fileExtension(item)}`
}

function bundlePrefix(item: FlowItem): string {
  const shortId = item.asset.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'asset'
  return `flow-${item.asset.meta.flow.mode}-${shortId}`
}

function buildRemixDraft(
  asset: FlowAsset,
  shotById: ReadonlyMap<string, StudioShot>,
): Partial<FlowDraft> {
  const flow = asset.meta.flow
  return {
    mode: flow.mode,
    prompt: flow.prompt,
    aspect: flow.aspect,
    model: flow.model,
    ...(typeof flow.durationSec === 'number' ? { durationSec: flow.durationSec } : {}),
    ...(typeof flow.embedSvg === 'boolean' ? { embedSvg: flow.embedSvg } : {}),
    sources: Array.isArray(flow.sources) ? flow.sources.map((s) => ({ ...s })) : [],
    ...(flow.targetShotId && shotById.has(flow.targetShotId)
      ? { targetShotId: flow.targetShotId }
      : {}),
  }
}

function buildFirstFrameDraft(asset: FlowAsset, targetShotId: string): Partial<FlowDraft> {
  const flow = asset.meta.flow
  return {
    mode: 'i2v',
    prompt: flow.prompt,
    aspect: flow.aspect,
    sources: [{ assetId: asset.id }],
    ...(targetShotId ? { targetShotId } : {}),
  }
}

function buildLayersDraft(asset: FlowAsset): Partial<FlowDraft> {
  return {
    mode: 'layers',
    model: 'nano3',
    prompt: '',
    aspect: asset.meta.flow.aspect,
    sources: [{ assetId: asset.id }],
  }
}

function buildSvgDraft(asset: FlowAsset): Partial<FlowDraft> {
  return {
    mode: 'svg',
    model: 'nano3',
    prompt: asset.meta.flow.prompt || '分层矢量拆解',
    aspect: asset.meta.flow.aspect,
    embedSvg: true,
    sources: [{ assetId: asset.id }],
  }
}

function formatItemDuration(item: FlowItem): string | null {
  if (!item.isVideo) return null
  if (typeof item.take?.durationMs === 'number' && item.take.durationMs > 0) {
    return formatDuration(item.take.durationMs / 1000)
  }
  const sec = item.asset.meta.flow.durationSec
  if (typeof sec === 'number' && sec > 0) return `${sec}s`
  return null
}

function PreviewDialog({
  auth,
  item,
  onClose,
}: {
  auth: AuthSession
  item: FlowItem
  onClose: () => void
}) {
  const url = useSafeFlowMediaUrl(
    auth,
    item.status === 'succeeded' ? item.blobSha : null,
    item.asset.meta.mime,
  )
  const flow = item.asset.meta.flow
  const modeLabel = MODE_LABEL[flow.mode]
  const duration = formatItemDuration(item)
  const outputs = itemOutputs(item)
  const hasLayers = outputs.length > 1 || flow.mode === 'layers' || flow.mode === 'svg'

  return (
    <StudioDialog label={`${modeLabel}预览`} onClose={onClose}>
      <div className="sfl-preview-dialog">
        <div className="sfl-preview-head">
          <strong>
            {modeLabel} · {flow.model}
            {outputs.length > 1 ? ` · ${outputs.length} 个文件` : ''}
          </strong>
          <button type="button" className="st-iconbtn" aria-label="关闭预览" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
        {hasLayers && outputs.length > 0 ? (
          <FlowLayersInspector auth={auth} outputs={outputs} bundlePrefix={bundlePrefix(item)} />
        ) : url ? (
          item.isVideo ? (
            <video
              className="sfl-preview-media"
              src={url}
              controls
              playsInline
              preload="metadata"
              aria-label={`${modeLabel}大图预览`}
            >
              <track kind="captions" />
            </video>
          ) : (
            <img
              className="sfl-preview-media"
              src={url}
              alt={flow.prompt || item.asset.name || 'Google Flow 生成图片'}
            />
          )
        ) : (
          <div className="sfl-placeholder sfl-placeholder-muted">
            <Loader2 size={20} className="st-spin" />
            <span>正在加载媒体预览…</span>
          </div>
        )}
        {flow.prompt && <p className="sfl-prompt">{flow.prompt}</p>}
        <div className="sfl-preview-foot">
          <div className="sfl-meta">
            <span>{flow.aspect}</span>
            {duration && (
              <>
                <span className="sfl-meta-sep">·</span>
                <span>{duration}</span>
              </>
            )}
            <span className="sfl-meta-sep">·</span>
            <span className="sfl-cost">{formatItemCost(item)}</span>
          </div>
          {url && (
            <a
              className="st-btn st-btn-sm st-btn-primary"
              href={url}
              download={downloadFileName(item)}
            >
              <Download size={14} />
              {isSvgPrimary(item) ? '下载 SVG' : '下载'}
            </a>
          )}
        </div>
      </div>
    </StudioDialog>
  )
}

function FlowItemCard({
  auth,
  item,
  highlighted,
  shotOptions,
  shotById,
  effectiveShotId,
  applyDisabledReason,
  isConfirming,
  confirmedShot,
  isApplyingThis,
  isApplyingAny,
  applyError,
  onSelectShot,
  onOpenPreview,
  onRemix,
  onFirstFrameVideo,
  onDecomposeLayers,
  onExportSvg,
  onRequestConfirm,
  onCancelConfirm,
  onConfirmApply,
}: {
  auth: AuthSession
  item: FlowItem
  highlighted: boolean
  shotOptions: ReactElement[]
  shotById: ReadonlyMap<string, StudioShot>
  effectiveShotId: string
  applyDisabledReason: string | null
  isConfirming: boolean
  confirmedShot: StudioShot | null
  isApplyingThis: boolean
  isApplyingAny: boolean
  applyError: string | undefined
  onSelectShot: (shotId: string) => void
  onOpenPreview: () => void
  onRemix: () => void
  onFirstFrameVideo: () => void
  onDecomposeLayers: () => void
  onExportSvg: () => void
  onRequestConfirm: () => void
  onCancelConfirm: () => void
  onConfirmApply: () => void
}) {
  const { asset, take, isVideo, status, blobSha } = item
  const flow = asset.meta.flow
  const url = useSafeFlowMediaUrl(auth, status === 'succeeded' ? blobSha : null, asset.meta.mime)
  const outputs = itemOutputs(item)
  const svgPrimary = isSvgPrimary(item)
  const [expanded, setExpanded] = useState(false)
  const cardRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (highlighted && typeof cardRef.current?.scrollIntoView === 'function') {
      cardRef.current.scrollIntoView({ block: 'nearest' })
    }
  }, [highlighted])

  const modeLabel = MODE_LABEL[flow.mode]
  const statusInfo = STATUS_META[status]
  const duration = formatItemDuration(item)
  const ago = formatAgo(asset.createdAt)
  const cost = formatItemCost(item)
  const originShot = flow.targetShotId ? shotById.get(flow.targetShotId) : undefined
  const canMedia = status === 'succeeded' && !!blobSha
  const longPrompt = flow.prompt.length > 130
  const applyBlocked = applyDisabledReason !== null

  return (
    <article
      ref={cardRef}
      className="sfl-card oc-surface-card"
      data-flow-asset-id={asset.id}
      data-highlight={highlighted ? 'true' : undefined}
    >
      <div className="sfl-stage">
        <div className="sfl-badges">
          <span className="st-chip st-chip-dark">
            {isVideo ? <Video size={12} /> : <ImageIcon size={12} />}
            {modeLabel}
          </span>
          <span className={statusInfo.chipClass}>
            {status === 'running' ? (
              <Loader2 size={12} className="st-spin" />
            ) : status === 'queued' ? (
              <Clock size={12} />
            ) : status === 'succeeded' ? (
              <Check size={12} />
            ) : status === 'failed' ? (
              <CircleAlert size={12} />
            ) : null}
            {statusInfo.label}
          </span>
          {highlighted && <span className="st-chip sfl-highlight-chip">当前定位</span>}
        </div>

        {canMedia && url ? (
          isVideo ? (
            <video
              className="sfl-media-el"
              src={url}
              controls
              playsInline
              preload="metadata"
              aria-label={`${modeLabel}结果：${flow.prompt || asset.name}`}
            >
              <track kind="captions" />
            </video>
          ) : (
            <button
              type="button"
              className="sfl-media-btn"
              aria-label={`放大预览：${flow.prompt || asset.name || modeLabel}`}
              onClick={onOpenPreview}
            >
              <img
                className="sfl-media-el"
                src={url}
                alt={flow.prompt || asset.name || 'Google Flow 生成图片'}
                loading="lazy"
                decoding="async"
              />
            </button>
          )
        ) : status === 'queued' || status === 'running' ? (
          <div className="sfl-placeholder st-placeholder">
            <div className="st-gen" aria-hidden="true" />
            <div className="st-genbar" aria-hidden="true">
              <i style={{ width: status === 'running' ? '62%' : '22%' }} />
            </div>
            <Loader2 size={20} className="st-spin" />
            <span>{status === 'running' ? 'Google Flow 正在生成…' : '已加入生成队列…'}</span>
          </div>
        ) : status === 'failed' ? (
          <div className="sfl-placeholder sfl-placeholder-bad">
            <CircleAlert size={20} />
            <span>{flowFailureText(take?.errorCode ?? null)}</span>
          </div>
        ) : status === 'canceled' ? (
          <div className="sfl-placeholder sfl-placeholder-muted">
            <span>本次生成已取消</span>
          </div>
        ) : (
          <div className="sfl-placeholder st-placeholder">
            <Loader2 size={18} className="st-spin" />
            <span>正在加载预览…</span>
          </div>
        )}
      </div>

      <div className="sfl-body">
        <div className="sfl-meta">
          <span>{flow.model}</span>
          <span className="sfl-meta-sep">·</span>
          <span>{flow.aspect}</span>
          {duration && (
            <>
              <span className="sfl-meta-sep">·</span>
              <span>{duration}</span>
            </>
          )}
          <span className="sfl-meta-sep">·</span>
          <span className="sfl-cost">{cost}</span>
          {ago && (
            <>
              <span className="sfl-meta-sep">·</span>
              <time dateTime={asset.createdAt}>{ago}</time>
            </>
          )}
          {originShot && <span className="sfl-origin-shot">原目标 {shotLabel(originShot)}</span>}
        </div>

        {flow.prompt && (
          <div className="sfl-prompt-wrap">
            <p
              className={`sfl-prompt${longPrompt && !expanded ? ' sfl-prompt-clamped' : ''}`}
              title={flow.prompt}
            >
              {flow.prompt}
            </p>
            {longPrompt && (
              <button
                type="button"
                className="sfl-prompt-toggle"
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? '收起提示词' : '展开全文'}
              </button>
            )}
          </div>
        )}

        <div className="sfl-actions">
          {canMedia && url && (
            <>
              <button type="button" className="st-btn st-btn-sm" onClick={onOpenPreview}>
                <ScanEye size={14} />
                {outputs.length > 1 ? `查看 ${outputs.length} 层` : '预览'}
              </button>
              <a className="st-btn st-btn-sm" href={url} download={downloadFileName(item)}>
                <Download size={14} />
                下载
              </a>
            </>
          )}
          <button type="button" className="st-btn st-btn-sm" onClick={onRemix}>
            <RotateCcw size={14} />
            复用参数
          </button>
          {!isVideo && canMedia && !svgPrimary && (
            <>
              <button type="button" className="st-btn st-btn-sm" onClick={onFirstFrameVideo}>
                <Film size={14} />
                首帧转视频
              </button>
              <button type="button" className="st-btn st-btn-sm" onClick={onDecomposeLayers}>
                <Layers size={14} />
                拆解 RGBA 图层
              </button>
              <button type="button" className="st-btn st-btn-sm" onClick={onExportSvg}>
                <FileCode2 size={14} />
                导出分层 SVG
              </button>
            </>
          )}
        </div>

        {canMedia && outputs.length > 1 && (
          <FlowLayersThumbStrip auth={auth} outputs={outputs} onOpen={onOpenPreview} />
        )}

        {canMedia && !svgPrimary && (
          <div className="sfl-adopt">
            <div className="sfl-adopt-row">
              <select
                className="sfl-shot-select"
                aria-label="目标镜头"
                value={effectiveShotId}
                disabled={applyBlocked || isApplyingAny || !shotOptions.length}
                onChange={(e) => onSelectShot(e.target.value)}
              >
                <option value="">选择目标镜头…</option>
                {shotOptions}
              </select>
              <button
                type="button"
                className="st-btn st-btn-sm sfl-btn-key"
                disabled={applyBlocked || !effectiveShotId || isApplyingAny}
                title={applyDisabledReason ?? (!effectiveShotId ? '请先选择目标镜头' : undefined)}
                aria-expanded={isConfirming}
                onClick={onRequestConfirm}
              >
                <Check size={14} />
                采用到镜头
              </button>
            </div>

            {!applyBlocked && !effectiveShotId && shotOptions.length > 0 && (
              <p className="sfl-hint">请先明确选择一个目标镜头后再采用。</p>
            )}

            {isConfirming && confirmedShot && !applyBlocked && (
              <section
                className={`sfl-confirm${isVideo ? ' sfl-confirm-video' : ''}`}
                aria-label="确认采用到镜头"
              >
                <p>
                  {isVideo
                    ? `确认将此视频采用到 ${shotLabel(confirmedShot)}？将直接替代该镜头当前版本。`
                    : `确认将此图片采用到 ${shotLabel(confirmedShot)}？将作为该镜头首帧，按项目设置重新拍摄视频，另需消耗积分。`}
                </p>
                <div className="sfl-confirm-actions">
                  <button
                    type="button"
                    className="st-btn st-btn-sm sfl-btn-key"
                    disabled={isApplyingAny}
                    onClick={onConfirmApply}
                  >
                    {isApplyingThis ? (
                      <>
                        <Loader2 size={14} className="st-spin" />
                        正在采用…
                      </>
                    ) : isVideo ? (
                      '确认采用'
                    ) : (
                      '确认采用并重拍'
                    )}
                  </button>
                  <button
                    type="button"
                    className="st-btn st-btn-sm st-btn-ghost"
                    disabled={isApplyingThis}
                    onClick={onCancelConfirm}
                  >
                    取消
                  </button>
                </div>
              </section>
            )}

            {applyError && (
              <p className="sfl-error" role="alert">
                {applyError}
              </p>
            )}
          </div>
        )}
      </div>
    </article>
  )
}

function FlowLibraryPanel(props: StudioFlowLibraryProps & { epoch: number }) {
  const { auth, view, selected, highlightId, onRemix, epoch } = props
  const { project } = view

  const [kindFilter, setKindFilter] = useState<FlowKindFilter>('all')
  const [shotOverrides, setShotOverrides] = useState<Record<string, string>>({})
  const [confirming, setConfirming] = useState<{ assetId: string; shotId: string } | null>(null)
  const [applyingAssetId, setApplyingAssetId] = useState<string | null>(null)
  const [applyErrors, setApplyErrors] = useState<Record<string, string>>({})
  const [previewAssetId, setPreviewAssetId] = useState<string | null>(null)

  const inflightRef = useRef<symbol | null>(null)
  const latestRef = useRef(props)
  useLayoutEffect(() => {
    latestRef.current = props
  })

  const shots = useMemo(() => [...view.shots].sort((a, b) => a.ordinal - b.ordinal), [view.shots])
  const shotById = useMemo(() => new Map(shots.map((s) => [s.id, s])), [shots])

  const uniqueSelected = useMemo(() => [...new Set(selected)], [selected])
  const singleSelectedShotId =
    uniqueSelected.length === 1 && shotById.has(uniqueSelected[0]!) ? uniqueSelected[0]! : ''

  const blockedReason = applyBlockedReason(project.status, shots.length)
  const applyBlocked = blockedReason !== null

  useLayoutEffect(() => {
    if (applyBlocked) {
      inflightRef.current = null
      setApplyingAssetId(null)
      setConfirming(null)
    }
  }, [applyBlocked])

  useLayoutEffect(
    () => () => {
      inflightRef.current = null
    },
    [],
  )

  const items = useMemo<FlowItem[]>(() => {
    const assets = view.assets.filter(isFlowAsset)
    if (!assets.length) return []
    const byAsset = latestFlowTakes(view.takes)
    return assets
      .map((asset) => {
        const take = byAsset.get(asset.id) ?? null
        const isVideo = isFlowVideoMode(asset.meta.flow.mode)
        const status: StudioTake['status'] = take
          ? take.status
          : asset.blobSha
            ? 'succeeded'
            : 'queued'
        const blobSha = take?.blobSha ?? asset.blobSha ?? null
        const createdMs = Date.parse(asset.createdAt) || Date.parse(take?.createdAt ?? '') || 0
        return { asset, take, isVideo, status, blobSha, createdMs }
      })
      .sort((a, b) => {
        if (b.createdMs !== a.createdMs) return b.createdMs - a.createdMs
        const bTakeMs = Date.parse(b.take?.createdAt ?? '') || 0
        const aTakeMs = Date.parse(a.take?.createdAt ?? '') || 0
        if (bTakeMs !== aTakeMs) return bTakeMs - aTakeMs
        return b.asset.id.localeCompare(a.asset.id)
      })
  }, [view.assets, view.takes])

  // Share immutable option elements, not the controlled value or the DOM of each card.
  const hasResults = useMemo(
    () => items.some((item) => item.status === 'succeeded' && item.blobSha),
    [items],
  )
  const shotOptions = useMemo(
    () =>
      hasResults
        ? shots.map((shot) => (
            <option key={shot.id} value={shot.id}>
              {shotLabel(shot)}
            </option>
          ))
        : [],
    [hasResults, shots],
  )
  const imageCount = useMemo(() => items.filter((item) => !item.isVideo).length, [items])
  const videoCount = items.length - imageCount

  const highlightedAssetId = useMemo(() => {
    if (!highlightId) return null
    const match = items.find(
      (item) => item.asset.id === highlightId || item.take?.id === highlightId,
    )
    return match?.asset.id ?? null
  }, [highlightId, items])

  const lastHighlightRef = useRef<string | null>(null)
  useEffect(() => {
    if (!highlightedAssetId) {
      lastHighlightRef.current = null
      return
    }
    if (lastHighlightRef.current === highlightedAssetId) return
    lastHighlightRef.current = highlightedAssetId
    const match = items.find((item) => item.asset.id === highlightedAssetId)
    if (!match) return
    setKindFilter((prev) =>
      (prev === 'image' && match.isVideo) || (prev === 'video' && !match.isVideo) ? 'all' : prev,
    )
  }, [highlightedAssetId, items])

  const visibleItems = useMemo(() => {
    if (kindFilter === 'image') return items.filter((item) => !item.isVideo)
    if (kindFilter === 'video') return items.filter((item) => item.isVideo)
    return items
  }, [items, kindFilter])

  const previewItem = useMemo(
    () =>
      previewAssetId ? (items.find((item) => item.asset.id === previewAssetId) ?? null) : null,
    [items, previewAssetId],
  )

  function resolveShotId(item: FlowItem): string {
    const override = shotOverrides[item.asset.id]
    if (override !== undefined) {
      return override && shotById.has(override) ? override : ''
    }
    const flowTarget = item.asset.meta.flow.targetShotId
    if (flowTarget && shotById.has(flowTarget)) return flowTarget
    return singleSelectedShotId
  }

  async function applyToShot(assetId: string, shotId: string) {
    if (inflightRef.current) return
    if (applyBlocked || auth.snapshot().epoch !== epoch) return
    if (!shotById.has(shotId)) return

    const token = Symbol('apply-flow')
    inflightRef.current = token
    const isCurrent = () =>
      inflightRef.current === token &&
      auth.snapshot().epoch === epoch &&
      latestRef.current.auth === auth &&
      latestRef.current.view.project.id === project.id &&
      !APPLY_FORBIDDEN_STATUSES.has(latestRef.current.view.project.status)

    setApplyingAssetId(assetId)
    setApplyErrors((prev) => {
      if (!(assetId in prev)) return prev
      const next = { ...prev }
      delete next[assetId]
      return next
    })

    try {
      await studioApi.applyFlow(auth, project.id, { assetId, shotId })
      if (!isCurrent()) return
      setConfirming(null)
      latestRef.current.onRefresh()
      latestRef.current.onApplied(shotId)
    } catch (err) {
      if (!isCurrent()) return
      setApplyErrors((prev) => ({ ...prev, [assetId]: studioErrorText(err) }))
    } finally {
      if (inflightRef.current === token) {
        inflightRef.current = null
        if (
          auth.snapshot().epoch === epoch &&
          latestRef.current.auth === auth &&
          latestRef.current.view.project.id === project.id
        ) {
          setApplyingAssetId(null)
        }
      }
    }
  }

  return (
    <section className="sfl-root" aria-label="Google Flow 结果与历史">
      {items.length > 0 && (
        <div className="sfl-toolbar">
          <span className="sfl-count">共 {items.length} 条记录</span>
          <fieldset className="sfl-filter" aria-label="按类型筛选">
            <button
              type="button"
              aria-pressed={kindFilter === 'all'}
              onClick={() => setKindFilter('all')}
            >
              全部 {items.length}
            </button>
            <button
              type="button"
              aria-pressed={kindFilter === 'image'}
              onClick={() => setKindFilter('image')}
            >
              图片 {imageCount}
            </button>
            <button
              type="button"
              aria-pressed={kindFilter === 'video'}
              onClick={() => setKindFilter('video')}
            >
              视频 {videoCount}
            </button>
          </fieldset>
        </div>
      )}

      {blockedReason && hasResults && (
        <output className="sfl-notice" data-testid="flow-apply-blocked">
          <CircleAlert size={15} />
          <span>{blockedReason}</span>
        </output>
      )}

      {items.length === 0 ? (
        <div className="sfl-empty">
          <div className="sfl-empty-icon">
            <Sparkles size={18} />
          </div>
          <h3>还没有 Google Flow 生成记录</h3>
          <p>
            在本项目生成的图片与视频会按时间倒序保留在这里，可随时预览、下载、复用参数或采用到镜头。
          </p>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="sfl-empty">
          <h3>当前筛选下暂无记录</h3>
          <button type="button" className="st-btn st-btn-sm" onClick={() => setKindFilter('all')}>
            查看全部记录
          </button>
        </div>
      ) : (
        <div className="sfl-list">
          {visibleItems.map((item) => {
            const effectiveShotId = resolveShotId(item)
            const isConfirming =
              confirming?.assetId === item.asset.id &&
              confirming.shotId === effectiveShotId &&
              shotById.has(confirming.shotId)
            const confirmedShot = isConfirming ? (shotById.get(confirming.shotId) ?? null) : null
            return (
              <FlowItemCard
                key={item.asset.id}
                auth={auth}
                item={item}
                highlighted={highlightedAssetId === item.asset.id}
                shotOptions={shotOptions}
                shotById={shotById}
                effectiveShotId={effectiveShotId}
                applyDisabledReason={blockedReason}
                isConfirming={isConfirming}
                confirmedShot={confirmedShot}
                isApplyingThis={applyingAssetId === item.asset.id}
                isApplyingAny={applyingAssetId !== null}
                applyError={applyErrors[item.asset.id]}
                onSelectShot={(shotId) => {
                  setShotOverrides((prev) => ({ ...prev, [item.asset.id]: shotId }))
                  setConfirming((prev) => (prev?.assetId === item.asset.id ? null : prev))
                  setApplyErrors((prev) => {
                    if (!(item.asset.id in prev)) return prev
                    const next = { ...prev }
                    delete next[item.asset.id]
                    return next
                  })
                }}
                onOpenPreview={() => setPreviewAssetId(item.asset.id)}
                onRemix={() => onRemix(buildRemixDraft(item.asset, shotById))}
                onFirstFrameVideo={() => onRemix(buildFirstFrameDraft(item.asset, effectiveShotId))}
                onDecomposeLayers={() => onRemix(buildLayersDraft(item.asset))}
                onExportSvg={() => onRemix(buildSvgDraft(item.asset))}
                onRequestConfirm={() => {
                  if (applyBlocked || !effectiveShotId || applyingAssetId !== null) return
                  setConfirming({ assetId: item.asset.id, shotId: effectiveShotId })
                }}
                onCancelConfirm={() => {
                  if (applyingAssetId === item.asset.id) return
                  setConfirming(null)
                }}
                onConfirmApply={() => {
                  if (!confirming || confirming.assetId !== item.asset.id) return
                  void applyToShot(item.asset.id, confirming.shotId)
                }}
              />
            )
          })}
        </div>
      )}

      {previewItem && (
        <PreviewDialog auth={auth} item={previewItem} onClose={() => setPreviewAssetId(null)} />
      )}
    </section>
  )
}

const noSubscription = () => () => {}

export function StudioFlowLibrary(props: StudioFlowLibraryProps) {
  const {
    auth,
    view: { project },
  } = props
  const epoch = useSyncExternalStore(
    auth.subscribeAccessGeneration ?? noSubscription,
    () => auth.snapshot().epoch,
  )
  const [session, setSession] = useState({ auth, generation: 0 })
  if (session.auth !== auth) setSession({ auth, generation: session.generation + 1 })
  const key = `${session.generation}:${project.id}:${epoch}`
  return <FlowLibraryPanel key={key} {...props} epoch={epoch} />
}
