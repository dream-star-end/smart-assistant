import {
  ArrowLeftRight,
  ChevronDown,
  ChevronUp,
  CircleAlert,
  Loader2,
  Upload,
  X,
} from 'lucide-react'
import {
  type ChangeEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'

import { UPLOAD_IMAGE_TYPES, studioApi, studioErrorText } from '../../lib/studio/api'
import { type FlowDraft, type FlowMode, isFlowAsset } from '../../lib/studio/flow'
import { shotSpec } from '../../lib/studio/model'
import type { StudioAsset, StudioProjectView, StudioShot, StudioTake } from '../../lib/studio/types'
import type { AuthSession } from '../../lib/types'
import { MediaThumb } from './MediaThumb'
import { shotNumber } from './StudioDirectorModel'
import './StudioFlowSources.css'

export const FLOW_SOURCE_MAX_BYTES = 10 * 1024 * 1024

export type FlowSourceRef = FlowDraft['sources'][number]

export interface StudioFlowSourcesProps {
  auth: AuthSession
  view: StudioProjectView
  sources: FlowDraft['sources']
  onChange: (v: FlowDraft['sources']) => void
  mode: FlowMode
  max: number
  onRefresh: () => void
  onBusyChange: (v: boolean) => void
}

type PickerFilter = 'all' | 'assets' | 'frames'

const ASSET_KIND_LABEL: Record<StudioAsset['kind'], string> = {
  character: '角色',
  scene: '场景',
  style: '风格',
  voice: '音色',
  reference: '参考',
  upload: '上传',
}

const noSubscription = () => () => {}

export function flowModeUsesSources(mode: FlowMode): boolean {
  return mode === 'i2i' || mode === 'layers' || mode === 'svg' || mode === 'i2v' || mode === 'r2v'
}

export function flowEffectiveMax(mode: FlowMode, max: number): number {
  if (!flowModeUsesSources(mode)) return 0
  const n = Number.isFinite(max) ? Math.max(0, Math.floor(max)) : 0
  if (mode === 'layers') return Math.min(n, 1)
  return mode === 'i2v' ? Math.min(n, 2) : n
}

function sourceKey(ref: FlowSourceRef): string {
  return 'assetId' in ref ? `asset:${ref.assetId}` : `take:${ref.takeId}`
}

function assetMime(asset: StudioAsset): string {
  return typeof asset.meta?.mime === 'string' ? asset.meta.mime.trim().toLowerCase() : ''
}

export function isSelectableImageAsset(asset: StudioAsset): boolean {
  if (!asset.blobSha) return false
  if (asset.kind === 'voice' || asset.voiceId) return false
  const mime = assetMime(asset)
  if (mime === 'image/svg+xml') return false
  if (mime) return mime.startsWith('image/')
  if (isFlowAsset(asset)) {
    return (
      asset.meta.flow.mode === 't2i' ||
      asset.meta.flow.mode === 'i2i' ||
      asset.meta.flow.mode === 'layers'
    )
  }
  const metaKind =
    typeof asset.meta?.mediaKind === 'string'
      ? asset.meta.mediaKind.toLowerCase()
      : typeof asset.meta?.kind === 'string'
        ? asset.meta.kind.toLowerCase()
        : ''
  if (metaKind === 'audio' || metaKind === 'video') return false
  return true
}

function assetAsTake(asset: StudioAsset): StudioTake | null {
  if (!asset.blobSha) return null
  return {
    id: `asset:${asset.id}`,
    ownerKind: 'bible',
    ownerId: asset.id,
    version: 0,
    provider: '',
    model: '',
    op: '',
    status: 'succeeded',
    errorCode: null,
    costCredits: '0',
    qa: null,
    blobSha: asset.blobSha,
    createdAt: asset.createdAt,
    finishedAt: asset.createdAt,
  }
}

function mergeUniqueSources(
  base: FlowDraft['sources'],
  added: FlowDraft['sources'],
  limit: number,
): FlowDraft['sources'] {
  const seen = new Set(base.map(sourceKey))
  const next = [...base]
  for (const item of added) {
    if (next.length >= limit) break
    const key = sourceKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    next.push(item)
  }
  return next
}

interface ShotFrameOption {
  take: StudioTake
  shot: StudioShot
  label: string
  sublabel: string
}

interface ResolvedSource {
  ref: FlowSourceRef
  renderKey: string
  index: number
  label: string
  sublabel: string
  take: StudioTake | null
}

function slotBadge(mode: FlowMode, index: number): string {
  if (mode === 'i2v') {
    if (index === 0) return '首帧'
    if (index === 1) return '尾帧'
  }
  return `#${index + 1}`
}

export function StudioFlowSources(props: StudioFlowSourcesProps) {
  const { auth, view, sources, onChange, mode, max } = props
  const projectId = view.project.id
  const epoch = useSyncExternalStore(
    auth.subscribeAccessGeneration ?? noSubscription,
    () => auth.snapshot().epoch,
  )

  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState('')
  const [filter, setFilter] = useState<PickerFilter>('all')
  const [localAssets, setLocalAssets] = useState<StudioAsset[]>([])

  const fileInputRef = useRef<HTMLInputElement>(null)
  const uploadTokenRef = useRef<symbol | null>(null)
  const reportedBusyRef = useRef(false)
  const latest = useRef(props)
  useLayoutEffect(() => {
    latest.current = props
  })

  const effectiveMax = flowEffectiveMax(mode, max)

  const prevScopeRef = useRef({ auth, epoch, projectId, mode, enabled: effectiveMax > 0 })
  useLayoutEffect(() => {
    const prev = prevScopeRef.current
    const enabled = effectiveMax > 0
    const identityChanged =
      prev.auth !== auth || prev.epoch !== epoch || prev.projectId !== projectId
    const formChanged = prev.mode !== mode || (prev.enabled && !enabled)
    if (!identityChanged && !formChanged) {
      prevScopeRef.current = { auth, epoch, projectId, mode, enabled }
      return
    }
    prevScopeRef.current = { auth, epoch, projectId, mode, enabled }
    if (uploadTokenRef.current !== null) {
      uploadTokenRef.current = null
      setUploading(false)
    }
    if (reportedBusyRef.current) {
      reportedBusyRef.current = false
      latest.current.onBusyChange(false)
    }
    setError('')
    if (identityChanged) {
      setLocalAssets([])
      setFilter('all')
    }
  }, [auth, epoch, projectId, mode, effectiveMax])

  useLayoutEffect(
    () => () => {
      if (uploadTokenRef.current !== null) {
        uploadTokenRef.current = null
        setUploading(false)
      }
      if (reportedBusyRef.current) {
        reportedBusyRef.current = false
        latest.current.onBusyChange(false)
      }
    },
    [],
  )

  const shotById = useMemo(() => new Map(view.shots.map((s) => [s.id, s])), [view.shots])
  const takeById = useMemo(() => new Map(view.takes.map((t) => [t.id, t])), [view.takes])

  const imageAssets = useMemo(() => {
    const out: StudioAsset[] = []
    const seen = new Set<string>()
    for (const asset of view.assets) {
      if (!isSelectableImageAsset(asset) || seen.has(asset.id)) continue
      seen.add(asset.id)
      out.push(asset)
    }
    for (const asset of localAssets) {
      if (!isSelectableImageAsset(asset) || seen.has(asset.id)) continue
      seen.add(asset.id)
      out.push(asset)
    }
    return out
  }, [view.assets, localAssets])

  const allAssetsById = useMemo(() => {
    const map = new Map<string, StudioAsset>()
    for (const asset of view.assets) map.set(asset.id, asset)
    for (const asset of localAssets) if (!map.has(asset.id)) map.set(asset.id, asset)
    return map
  }, [view.assets, localAssets])

  const shotFrames = useMemo<ShotFrameOption[]>(() => {
    const eligible = view.takes.filter(
      (t) =>
        t.ownerKind === 'shot_frame' &&
        t.status === 'succeeded' &&
        Boolean(t.blobSha) &&
        shotById.has(t.ownerId),
    )
    const countByShot = new Map<string, number>()
    for (const t of eligible) {
      countByShot.set(t.ownerId, (countByShot.get(t.ownerId) ?? 0) + 1)
    }
    return eligible
      .map((take) => {
        const shot = shotById.get(take.ownerId)!
        const title = shotSpec(shot).title
        const num = shotNumber(shot.ordinal)
        const multi = (countByShot.get(shot.id) ?? 0) > 1
        return {
          take,
          shot,
          label: title ? `${num} · ${title}` : num,
          sublabel: multi ? `首帧 v${take.version}` : '首帧',
        }
      })
      .sort((a, b) => {
        if (a.shot.ordinal !== b.shot.ordinal) return a.shot.ordinal - b.shot.ordinal
        const aActive = a.shot.activeTakeId === a.take.id ? 1 : 0
        const bActive = b.shot.activeTakeId === b.take.id ? 1 : 0
        if (aActive !== bActive) return bActive - aActive
        return b.take.version - a.take.version
      })
  }, [view.takes, shotById])

  const selectedIndexByKey = useMemo(() => {
    const map = new Map<string, number>()
    sources.forEach((ref, idx) => {
      const k = sourceKey(ref)
      if (!map.has(k)) map.set(k, idx)
    })
    return map
  }, [sources])

  const resolvedSources = useMemo<ResolvedSource[]>(() => {
    const occ = new Map<string, number>()
    return sources.map((ref, index) => {
      const baseKey = sourceKey(ref)
      const count = occ.get(baseKey) ?? 0
      occ.set(baseKey, count + 1)
      const renderKey = count === 0 ? baseKey : `${baseKey}#${count}`
      if ('assetId' in ref) {
        const asset = allAssetsById.get(ref.assetId)
        if (asset) {
          return {
            ref,
            renderKey,
            index,
            label: asset.name || '未命名图片',
            sublabel: ASSET_KIND_LABEL[asset.kind] ?? '图片',
            take: assetAsTake(asset),
          }
        }
        return {
          ref,
          renderKey,
          index,
          label: '已选素材',
          sublabel: '未在当前列表',
          take: null,
        }
      }
      const take = takeById.get(ref.takeId) ?? null
      const shot = take ? shotById.get(take.ownerId) : undefined
      if (take) {
        const title = shot ? shotSpec(shot).title : undefined
        const num = shot ? shotNumber(shot.ordinal) : '镜头首帧'
        return {
          ref,
          renderKey,
          index,
          label: title ? `${num} · ${title}` : num,
          sublabel: `首帧 v${take.version}`,
          take,
        }
      }
      return {
        ref,
        renderKey,
        index,
        label: '已选首帧',
        sublabel: '未在当前列表',
        take: null,
      }
    })
  }, [sources, allAssetsById, takeById, shotById])

  if (effectiveMax <= 0) return null

  const atLimit = sources.length >= effectiveMax
  const overLimit = sources.length > effectiveMax

  const setBusy = (next: boolean) => {
    if (reportedBusyRef.current === next) return
    reportedBusyRef.current = next
    latest.current.onBusyChange(next)
  }

  const toggleSource = (ref: FlowSourceRef) => {
    const key = sourceKey(ref)
    const existing = selectedIndexByKey.get(key)
    if (existing !== undefined) {
      onChange(sources.filter((_, idx) => idx !== existing))
      return
    }
    if (sources.length >= effectiveMax) return
    onChange([...sources, ref])
  }

  const removeAt = (index: number) => {
    onChange(sources.filter((_, idx) => idx !== index))
  }

  const moveItem = (from: number, to: number) => {
    if (to < 0 || to >= sources.length || from === to) return
    const next = [...sources]
    const [picked] = next.splice(from, 1)
    next.splice(to, 0, picked!)
    onChange(next)
  }

  const swapFrames = () => {
    if (mode !== 'i2v' || sources.length < 2) return
    const next = [...sources]
    ;[next[0], next[1]] = [next[1]!, next[0]!]
    onChange(next)
  }

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = [...(e.target.files ?? [])]
    e.target.value = ''
    if (!files.length || uploading) return

    const startAuth = latest.current.auth
    const startEpoch = startAuth.snapshot().epoch
    const startProjectId = latest.current.view.project.id
    const startMode = latest.current.mode
    const startMax = flowEffectiveMax(startMode, latest.current.max)
    if (startMax <= 0) return

    const remaining = Math.max(0, startMax - latest.current.sources.length)
    if (remaining <= 0) {
      setError(`当前模式最多选择 ${startMax} 张图片`)
      return
    }

    const errors: string[] = []
    const valid: File[] = []
    for (const file of files) {
      if (!UPLOAD_IMAGE_TYPES.includes(file.type)) {
        errors.push(`${file.name}：仅支持 PNG、JPG、WebP 图片`)
        continue
      }
      if (file.size <= 0) {
        errors.push(`${file.name}：文件内容为空`)
        continue
      }
      if (file.size > FLOW_SOURCE_MAX_BYTES) {
        errors.push(`${file.name}：图片不能超过 10 MiB`)
        continue
      }
      valid.push(file)
    }

    const toUpload = valid.slice(0, remaining)
    if (valid.length > remaining) {
      errors.push(`当前模式最多 ${startMax} 张，已忽略超出上限的 ${valid.length - remaining} 张`)
    }
    if (!toUpload.length) {
      setError(errors.join('；'))
      return
    }

    const token = Symbol('flow-source-upload')
    uploadTokenRef.current = token
    const isCurrent = () =>
      uploadTokenRef.current === token &&
      latest.current.auth === startAuth &&
      startAuth.snapshot().epoch === startEpoch &&
      latest.current.view.project.id === startProjectId &&
      latest.current.mode === startMode

    setError('')
    setUploading(true)
    setBusy(true)

    const uploaded: StudioAsset[] = []
    try {
      for (const file of toUpload) {
        if (!isCurrent()) return
        try {
          const asset = await studioApi.uploadAsset(startAuth, startProjectId, file)
          if (!isCurrent()) return
          uploaded.push(asset)
        } catch (err) {
          if (!isCurrent()) return
          const msg = studioErrorText(err)
          errors.push(toUpload.length > 1 ? `${file.name}：${msg}` : msg)
        }
      }

      if (!isCurrent()) return

      if (uploaded.length > 0) {
        setLocalAssets((prev) => {
          const ids = new Set(prev.map((a) => a.id))
          return [...prev, ...uploaded.filter((a) => !ids.has(a.id))]
        })
        const liveMax = flowEffectiveMax(latest.current.mode, latest.current.max)
        const merged = mergeUniqueSources(
          latest.current.sources,
          uploaded.map((a) => ({ assetId: a.id })),
          liveMax,
        )
        if (merged.length > latest.current.sources.length) {
          latest.current.onChange(merged)
        } else {
          errors.push(`当前模式最多 ${liveMax} 张，新图片已保存到项目素材库`)
        }
        latest.current.onRefresh()
      }

      if (errors.length > 0) {
        setError(
          uploaded.length > 0
            ? `已上传 ${uploaded.length} 张；${errors.join('；')}`
            : errors.join('；'),
        )
      }
    } finally {
      if (uploadTokenRef.current === token) {
        uploadTokenRef.current = null
        setUploading(false)
        setBusy(false)
      }
    }
  }

  const showAssets = filter === 'all' || filter === 'assets'
  const showFrames = filter === 'all' || filter === 'frames'
  const hasBothGroups = imageAssets.length > 0 && shotFrames.length > 0
  const headingText =
    mode === 'i2v'
      ? effectiveMax >= 2
        ? '首尾帧'
        : '首帧'
      : mode === 'layers'
        ? '待拆解图片'
        : mode === 'svg'
          ? '底图与参考图（可选）'
          : '参考图'
  const hintText =
    mode === 'i2v'
      ? effectiveMax >= 2
        ? '第 1 张为首帧（必填），第 2 张为尾帧（可选）；支持 PNG / JPG / WebP，单张 ≤ 10 MiB。'
        : '选择 1 张图片作为首帧；支持 PNG / JPG / WebP，单张 ≤ 10 MiB。'
      : mode === 'layers'
        ? '选择 1 张 PNG / JPG / WebP 图片拆解为背景与透明前景 RGBA 图层，单张 ≤ 10 MiB。'
        : mode === 'svg'
          ? `第 1 张将作为 SVG 转换底图，其余为参考图（最多 ${effectiveMax} 张，可留空纯文生 SVG）；支持 PNG / JPG / WebP，单张 ≤ 10 MiB。`
          : `按顺序作为${mode === 'i2i' ? '编辑' : '视频'}参考图，最多 ${effectiveMax} 张；支持 PNG / JPG / WebP，单张 ≤ 10 MiB。`

  const firstFrame = mode === 'i2v' ? (resolvedSources[0] ?? null) : null
  const lastFrame = mode === 'i2v' && effectiveMax >= 2 ? (resolvedSources[1] ?? null) : null
  const extraI2v = mode === 'i2v' ? resolvedSources.slice(effectiveMax) : []

  return (
    <section className="sfs-root" aria-label={headingText} data-testid="studio-flow-sources">
      <div className="sfs-head">
        <div className="sfs-title-wrap">
          <h4 className="sfs-title">{headingText}</h4>
          <span
            className="sfs-count"
            data-active={sources.length > 0 && !overLimit}
            data-over={overLimit}
          >
            {sources.length} / {effectiveMax}
          </span>
        </div>
        <div className="sfs-actions">
          {mode === 'i2v' && effectiveMax >= 2 && (
            <button
              type="button"
              className="st-btn st-btn-sm"
              disabled={sources.length < 2}
              onClick={swapFrames}
            >
              <ArrowLeftRight size={14} aria-hidden="true" />
              互换首尾帧
            </button>
          )}
          <input
            ref={fileInputRef}
            type="file"
            className="sfs-file-input"
            aria-label="上传本地图片"
            accept={UPLOAD_IMAGE_TYPES.join(',')}
            multiple={effectiveMax > 1}
            onChange={(e) => void handleFileChange(e)}
          />
          <button
            type="button"
            className="st-btn st-btn-sm"
            disabled={uploading || atLimit}
            onClick={() => fileInputRef.current?.click()}
          >
            {uploading ? (
              <Loader2 size={14} className="st-spin" aria-hidden="true" />
            ) : (
              <Upload size={14} aria-hidden="true" />
            )}
            {uploading ? '上传中…' : '上传图片'}
          </button>
        </div>
      </div>

      <p className="sfs-hint">{hintText}</p>

      {error && (
        <div role="alert" className="sfs-error">
          <CircleAlert size={14} className="sfs-error-icon" aria-hidden="true" />
          <span className="sfs-error-text">{error}</span>
          <button
            type="button"
            className="sfs-error-close"
            aria-label="关闭错误提示"
            onClick={() => setError('')}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      )}

      {mode === 'i2v' ? (
        <>
          <div className="sfs-frames" data-single={effectiveMax < 2}>
            <div className="sfs-frame-slot" data-empty={!firstFrame}>
              {firstFrame ? (
                <>
                  <div className="sfs-frame-head">
                    <span className="sfs-role-badge" data-primary="true">
                      首帧
                    </span>
                    <button
                      type="button"
                      className="sfs-icon-btn"
                      data-danger="true"
                      aria-label={`移除首帧（${firstFrame.label}）`}
                      onClick={() => removeAt(0)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </div>
                  <MediaThumb auth={auth} take={firstFrame.take} className="sfs-frame-thumb" />
                  <span className="sfs-frame-name" title={firstFrame.label}>
                    {firstFrame.label}
                  </span>
                </>
              ) : (
                <>
                  <span className="sfs-frame-empty-label">首帧（必填）</span>
                  <span className="sfs-frame-empty-sub">从下方选择或上传</span>
                </>
              )}
            </div>

            {effectiveMax >= 2 && (
              <div className="sfs-frame-slot" data-empty={!lastFrame}>
                {lastFrame ? (
                  <>
                    <div className="sfs-frame-head">
                      <span className="sfs-role-badge">尾帧</span>
                      <button
                        type="button"
                        className="sfs-icon-btn"
                        data-danger="true"
                        aria-label={`移除尾帧（${lastFrame.label}）`}
                        onClick={() => removeAt(1)}
                      >
                        <X size={14} aria-hidden="true" />
                      </button>
                    </div>
                    <MediaThumb auth={auth} take={lastFrame.take} className="sfs-frame-thumb" />
                    <span className="sfs-frame-name" title={lastFrame.label}>
                      {lastFrame.label}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="sfs-frame-empty-label">尾帧（可选）</span>
                    <span className="sfs-frame-empty-sub">再选 1 张指定结尾画面</span>
                  </>
                )}
              </div>
            )}
          </div>

          {extraI2v.length > 0 && (
            <div className="sfs-order-wrap">
              <div className="sfs-subhead">超出当前模式上限的素材</div>
              <ol className="sfs-order-list">
                {extraI2v.map((item) => (
                  <li key={item.renderKey} className="sfs-order-item" data-over="true">
                    <span className="sfs-role-badge" data-over="true">
                      #{item.index + 1}
                    </span>
                    <MediaThumb auth={auth} take={item.take} className="sfs-order-thumb" />
                    <div className="sfs-order-meta">
                      <span className="sfs-order-name">{item.label}</span>
                      <span className="sfs-order-sub">{item.sublabel}</span>
                    </div>
                    <button
                      type="button"
                      className="sfs-icon-btn"
                      data-danger="true"
                      aria-label={`移除第 ${item.index + 1} 张（${item.label}）`}
                      onClick={() => removeAt(item.index)}
                    >
                      <X size={14} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ol>
            </div>
          )}
        </>
      ) : resolvedSources.length > 0 ? (
        <div className="sfs-order-wrap">
          <div className="sfs-order-bar">
            <span className="sfs-subhead">已选顺序</span>
            {resolvedSources.length > 1 && (
              <button type="button" className="sfs-clear" onClick={() => onChange([])}>
                清空
              </button>
            )}
          </div>
          <ol className="sfs-order-list" aria-label="已选素材顺序">
            {resolvedSources.map((item) => (
              <li
                key={item.renderKey}
                className="sfs-order-item"
                data-over={item.index >= effectiveMax}
              >
                <span
                  className="sfs-role-badge"
                  data-primary={item.index === 0 && item.index < effectiveMax}
                  data-over={item.index >= effectiveMax}
                >
                  #{item.index + 1}
                </span>
                <MediaThumb auth={auth} take={item.take} className="sfs-order-thumb" />
                <div className="sfs-order-meta">
                  <span className="sfs-order-name" title={item.label}>
                    {item.label}
                  </span>
                  <span className="sfs-order-sub">{item.sublabel}</span>
                </div>
                <div className="sfs-order-controls">
                  {resolvedSources.length > 1 && (
                    <>
                      <button
                        type="button"
                        className="sfs-icon-btn"
                        disabled={item.index === 0}
                        aria-label={`前移第 ${item.index + 1} 张（${item.label}）`}
                        onClick={() => moveItem(item.index, item.index - 1)}
                      >
                        <ChevronUp size={15} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="sfs-icon-btn"
                        disabled={item.index === resolvedSources.length - 1}
                        aria-label={`后移第 ${item.index + 1} 张（${item.label}）`}
                        onClick={() => moveItem(item.index, item.index + 1)}
                      >
                        <ChevronDown size={15} aria-hidden="true" />
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    className="sfs-icon-btn"
                    data-danger="true"
                    aria-label={`移除第 ${item.index + 1} 张（${item.label}）`}
                    onClick={() => removeAt(item.index)}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ol>
        </div>
      ) : (
        <div className="sfs-empty-selected">尚未选择素材，请从下方挑选或上传本地图片</div>
      )}

      <div className="sfs-picker">
        {hasBothGroups && (
          <fieldset className="sfs-filter-row" aria-label="素材来源筛选">
            <button
              type="button"
              className="sfs-filter-btn"
              aria-pressed={filter === 'all'}
              onClick={() => setFilter('all')}
            >
              全部 ({imageAssets.length + shotFrames.length})
            </button>
            <button
              type="button"
              className="sfs-filter-btn"
              aria-pressed={filter === 'assets'}
              onClick={() => setFilter('assets')}
            >
              项目图片 ({imageAssets.length})
            </button>
            <button
              type="button"
              className="sfs-filter-btn"
              aria-pressed={filter === 'frames'}
              onClick={() => setFilter('frames')}
            >
              镜头首帧 ({shotFrames.length})
            </button>
          </fieldset>
        )}

        {imageAssets.length === 0 && shotFrames.length === 0 ? (
          <div className="sfs-empty-pool">
            当前项目暂无可用图片素材或已完成镜头首帧，可直接上传本地图片。
          </div>
        ) : (
          <>
            {showAssets && imageAssets.length > 0 && (
              <div className="sfs-group">
                <div className="sfs-subhead">项目图片</div>
                <div className="sfs-grid">
                  {imageAssets.map((asset) => {
                    const ref: FlowSourceRef = { assetId: asset.id }
                    const selectedIdx = selectedIndexByKey.get(sourceKey(ref))
                    const selected = selectedIdx !== undefined
                    const label = asset.name || '未命名图片'
                    const badge = selected ? slotBadge(mode, selectedIdx) : null
                    return (
                      <button
                        key={asset.id}
                        type="button"
                        className="sfs-tile"
                        aria-pressed={selected}
                        aria-label={badge ? `${label}（已选 ${badge}）` : label}
                        disabled={!selected && atLimit}
                        onClick={() => toggleSource(ref)}
                      >
                        <MediaThumb
                          auth={auth}
                          take={assetAsTake(asset)}
                          className="sfs-tile-thumb"
                        >
                          {badge && (
                            <span
                              className="sfs-tile-badge"
                              data-secondary={mode === 'i2v' && selectedIdx === 1}
                            >
                              {badge}
                            </span>
                          )}
                        </MediaThumb>
                        <span className="sfs-tile-name" title={label}>
                          {label}
                        </span>
                        <span className="sfs-tile-sub">{ASSET_KIND_LABEL[asset.kind]}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}

            {showFrames && shotFrames.length > 0 && (
              <div className="sfs-group">
                <div className="sfs-subhead">镜头首帧</div>
                <div className="sfs-grid">
                  {shotFrames.map((item) => {
                    const ref: FlowSourceRef = { takeId: item.take.id }
                    const selectedIdx = selectedIndexByKey.get(sourceKey(ref))
                    const selected = selectedIdx !== undefined
                    const badge = selected ? slotBadge(mode, selectedIdx) : null
                    const fullLabel = `${item.label} ${item.sublabel}`
                    return (
                      <button
                        key={item.take.id}
                        type="button"
                        className="sfs-tile"
                        aria-pressed={selected}
                        aria-label={badge ? `${fullLabel}（已选 ${badge}）` : fullLabel}
                        disabled={!selected && atLimit}
                        onClick={() => toggleSource(ref)}
                      >
                        <MediaThumb auth={auth} take={item.take} className="sfs-tile-thumb">
                          {badge && (
                            <span
                              className="sfs-tile-badge"
                              data-secondary={mode === 'i2v' && selectedIdx === 1}
                            >
                              {badge}
                            </span>
                          )}
                        </MediaThumb>
                        <span className="sfs-tile-name" title={item.label}>
                          {item.label}
                        </span>
                        <span className="sfs-tile-sub">{item.sublabel}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}
