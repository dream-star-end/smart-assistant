import {
  Clapperboard,
  FileCode2,
  Film,
  Image as ImageIcon,
  Images,
  Layers,
  Minus,
  Plus,
  Sparkles,
  Video,
} from 'lucide-react'
import { useId } from 'react'

import type { FlowAspect, FlowDraft, FlowMode } from '../../lib/studio/flow'
import { formatCredits, formatModelPricing } from '../../lib/studio/format'
import { shotLabel } from '../../lib/studio/model'
import type {
  ProviderInfo,
  ProviderModel,
  ProvidersView,
  StudioProject,
  StudioShot,
} from '../../lib/studio/types'
import { shotNumber } from './StudioDirectorModel'

export const FLOW_PROMPT_MAX = 4000
export const IMAGE_ASPECTS: readonly FlowAspect[] = ['16:9', '9:16', '1:1', '4:3', '3:4']
export const VIDEO_ASPECTS: readonly FlowAspect[] = ['16:9', '9:16']

export interface FlowModeMeta {
  id: FlowMode
  kind: 'image' | 'video'
  label: string
  hint: string
  placeholder: string
}

export const FLOW_MODES: readonly FlowModeMeta[] = [
  {
    id: 't2i',
    kind: 'image',
    label: '文生图',
    hint: '仅用文字直接生成图片',
    placeholder: '描述画面主体、构图、光线与氛围…',
  },
  {
    id: 'i2i',
    kind: 'image',
    label: '图生图',
    hint: '结合 1–7 张参考图重绘或延展',
    placeholder: '描述基于参考图要做的风格、构图或内容调整…',
  },
  {
    id: 'layers',
    kind: 'image',
    label: '拆解 RGBA 图层',
    hint: '将 1 张图拆分为背景 + 透明前景 PNG 图层（Nano Banana 3）',
    placeholder: '可选：说明希望拆出哪些图层，留空则自动拆解…',
  },
  {
    id: 'svg',
    kind: 'image',
    label: '导出分层 SVG',
    hint: '生成结构化分层 SVG 与透明图层（可选最多 14 张图，Nano Banana 3）',
    placeholder: '描述分层矢量画面或希望拆出的图层结构…',
  },
  {
    id: 't2v',
    kind: 'video',
    label: '文生视频',
    hint: '仅用文字生成视频片段',
    placeholder: '描述镜头运动、主体动作、光影与节奏…',
  },
  {
    id: 'i2v',
    kind: 'video',
    label: '首尾帧视频',
    hint: '首帧必填，可选尾帧自然过渡',
    placeholder: '描述从首帧到尾帧之间的运镜与动态变化…',
  },
  {
    id: 'r2v',
    kind: 'video',
    label: '参考生视频',
    hint: '多图参考保持角色或场景一致',
    placeholder: '描述参考元素在视频中的动作与镜头语言…',
  },
]

const MODE_MAP = new Map<FlowMode, FlowModeMeta>(FLOW_MODES.map((m) => [m.id, m]))

export function modeMetaOf(mode: FlowMode): FlowModeMeta {
  return MODE_MAP.get(mode) ?? FLOW_MODES[0]
}

export function flowKindOf(mode: FlowMode): 'image' | 'video' {
  return mode === 't2i' || mode === 'i2i' || mode === 'layers' || mode === 'svg' ? 'image' : 'video'
}

export function modeNeedsSources(mode: FlowMode): boolean {
  return mode === 'i2i' || mode === 'layers' || mode === 'i2v' || mode === 'r2v'
}

export function modeAllowsSources(mode: FlowMode): boolean {
  return modeNeedsSources(mode) || mode === 'svg'
}

export function modePromptOptional(mode: FlowMode): boolean {
  return mode === 'layers'
}

export function isVeoModel(modelId: string): boolean {
  return /^veo/i.test(modelId)
}

export function isImagen4Model(modelId: string): boolean {
  return modelId === 'imagen4'
}

export function modelSupportsMode(model: ProviderModel, mode: FlowMode): boolean {
  if (mode === 'layers' || mode === 'svg') {
    return model.id === 'nano3' && model.ops.includes('image.edit')
  }
  const op = {
    t2i: 'image.generate',
    i2i: 'image.edit',
    t2v: 'video.from_text',
    i2v: 'video.from_image',
    r2v: 'video.from_image',
  }[mode]
  return model.ops.includes(op)
}

export function maxSourcesFor(mode: FlowMode, modelId: string): number {
  if (mode === 't2i' || mode === 't2v') return 0
  if (mode === 'layers') return 1
  if (mode === 'svg') return 14
  if (mode === 'i2v') return 2
  if (mode === 'i2i') return isImagen4Model(modelId) ? 3 : 7
  return isVeoModel(modelId) ? 3 : 7
}

export function flowProviderFor(
  providers: ProvidersView,
  kind: 'image' | 'video',
): ProviderInfo | null {
  const targetId = kind === 'image' ? 'flow-image' : 'flow-video'
  const kindView = providers.kinds.find((k) => k.kind === kind)
  return kindView?.providers.find((p) => p.id === targetId) ?? null
}

export function providerBlockMessage(
  provider: ProviderInfo | null,
  kind: 'image' | 'video',
): string | null {
  if (provider?.state === 'ready') return null
  const noun = kind === 'image' ? '图片' : '视频'
  if (provider?.state === 'offline') {
    return `Google Flow 当前离线，暂时无法生成${noun}。`
  }
  if (provider?.state === 'disabled') {
    return provider.reason === 'NOT_ALLOWED_FOR_USER'
      ? '当前账号未开通 Google Flow，暂不可使用。'
      : `Google Flow ${noun}服务已停用。`
  }
  return `Google Flow ${noun}服务尚未配置，暂不可用。`
}

export function isTerminalStatus(status: StudioProject['status']): boolean {
  return status === 'done' || status === 'failed' || status === 'canceled'
}

export function projectBlockReason(project: StudioProject): string | null {
  if (project.status === 'done') return '项目已完成，无法继续发起生成。'
  if (project.status === 'canceled') return '项目已取消，无法继续发起生成。'
  if (project.status === 'failed') return '项目已失败，无法继续发起生成。'
  if (project.status === 'paused') return '项目已暂停，请先恢复项目后再生成。'
  if (project.status === 'composing') return '项目正在合成成片，暂不可发起新生成。'
  if (
    project.status === 'awaiting_user' &&
    project.settings?.awaitingReason === 'provider_failure'
  ) {
    return '制作已暂停。请先在导演会话查看原因并继续。'
  }
  return null
}

export function clampInt(value: number, min: number, max: number): number {
  const rounded = Math.round(value)
  if (!Number.isFinite(rounded)) return min
  return Math.max(min, Math.min(max, rounded))
}

export interface DurationSpec {
  min: number
  max: number
  defaultSec: number
}

export function durationSpecFor(model: ProviderModel | null): DurationSpec {
  if (!model) return { min: 3, max: 15, defaultSec: 5 }
  if (model.pricing?.mode === 'per_second') {
    const min = model.pricing.minSec ?? 3
    const max = model.pricing.maxSec ?? 15
    return { min, max, defaultSec: clampInt(5, min, max) }
  }
  if (model.pricing?.mode === 'quote' || isVeoModel(model.id)) {
    return { min: 4, max: 8, defaultSec: 6 }
  }
  return { min: 3, max: 15, defaultSec: 5 }
}

export function computeMaxCredits(
  kind: 'image' | 'video',
  model: ProviderModel | null,
  durationSec: number,
): number | null {
  const pricing = model?.pricing
  if (!pricing) return null
  if (kind === 'image') {
    if (pricing.mode === 'fixed') return pricing.credits
    if (pricing.mode === 'quote') return pricing.maxCredits
    return null
  }
  if (pricing.mode === 'per_second') {
    const spec = durationSpecFor(model)
    return clampInt(durationSec, spec.min, spec.max) * pricing.creditsPerSec
  }
  if (pricing.mode === 'quote') return pricing.maxCredits
  if (pricing.mode === 'fixed') return pricing.credits
  return null
}

export function parseCreditsBigInt(raw: string): bigint {
  const trimmed = raw.trim()
  if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed)
  const n = Number(trimmed)
  return Number.isFinite(n) ? BigInt(Math.trunc(n)) : 0n
}

export function availableProjectCredits(project: StudioProject): bigint {
  return (
    parseCreditsBigInt(project.budgetCredits) -
    parseCreditsBigInt(project.spentCredits) -
    parseCreditsBigInt(project.reservedCredits)
  )
}

export function coerceAspect(
  aspect: FlowAspect | string | undefined,
  kind: 'image' | 'video',
): FlowAspect {
  if (kind === 'video') {
    return aspect === '9:16' ? '9:16' : '16:9'
  }
  if (aspect && (IMAGE_ASPECTS as readonly string[]).includes(aspect)) {
    return aspect as FlowAspect
  }
  return '16:9'
}

export function pickDefaultModel(
  models: readonly ProviderModel[],
  mode: FlowMode,
): ProviderModel | null {
  const eligible = models.filter((m) => modelSupportsMode(m, mode))
  return eligible.find((m) => m.isDefault) ?? eligible[0] ?? null
}

export function cloneSources(sources: FlowDraft['sources']): FlowDraft['sources'] {
  return sources.map((item) =>
    'assetId' in item ? { assetId: item.assetId } : { takeId: item.takeId },
  )
}

const MODE_ICON = {
  t2i: ImageIcon,
  i2i: Images,
  layers: Layers,
  svg: FileCode2,
  t2v: Video,
  i2v: Film,
  r2v: Sparkles,
} as const

export function ModeSelector(props: {
  mode: FlowMode
  disabled: boolean
  imageReady: boolean
  videoReady: boolean
  onSelect: (mode: FlowMode) => void
}) {
  const { mode, disabled, imageReady, videoReady, onSelect } = props
  return (
    <fieldset className="sfc-section" aria-label="生成模式" disabled={disabled}>
      <div className="sfc-section-head">
        <legend className="sfc-label">生成模式</legend>
        <span className="sfc-hint">{modeMetaOf(mode).hint}</span>
      </div>
      <div className="sfc-mode-grid">
        {FLOW_MODES.map((item) => {
          const Icon = MODE_ICON[item.id]
          const ready = item.kind === 'image' ? imageReady : videoReady
          const active = mode === item.id
          return (
            <button
              key={item.id}
              type="button"
              className="sfc-pill sfc-mode-btn"
              aria-pressed={active}
              data-unavailable={!ready || undefined}
              onClick={() => onSelect(item.id)}
            >
              <Icon size={14} aria-hidden="true" />
              <span>{item.label}</span>
            </button>
          )
        })}
      </div>
    </fieldset>
  )
}

export function ModelSelector(props: {
  mode: FlowMode
  kind: 'image' | 'video'
  models: readonly ProviderModel[]
  selectedModelId: string
  disabled: boolean
  onSelect: (modelId: string) => void
}) {
  const { mode, kind, models, selectedModelId, disabled, onSelect } = props
  const label = kind === 'image' ? '图片模型' : '视频模型'
  return (
    <fieldset className="sfc-section" aria-label={label} disabled={disabled}>
      <div className="sfc-section-head">
        <legend className="sfc-label">模型与单价</legend>
        <span className="sfc-hint">Google Flow</span>
      </div>
      {models.length === 0 ? (
        <div className="sfc-empty-note">当前模式下没有就绪的 Google Flow 模型。</div>
      ) : (
        <div className="sfc-model-list">
          {models.map((m) => {
            const supported = modelSupportsMode(m, mode)
            const active = supported && m.id === selectedModelId
            const priceText = formatModelPricing(m.pricing, kind)
            return (
              <button
                key={m.id}
                type="button"
                className={`sfc-model-card${active ? ' is-active' : ''}`}
                aria-pressed={active}
                disabled={disabled || !supported}
                onClick={() => onSelect(m.id)}
              >
                <span className="sfc-radio" aria-hidden="true" />
                <span className="sfc-model-body">
                  <span className="sfc-model-title">
                    <strong>{m.label}</strong>
                    {!supported && <span className="sfc-tag sfc-tag-muted">不支持此模式</span>}
                    {supported && maxSourcesFor(mode, m.id) === 3 && (
                      <span className="sfc-tag sfc-tag-muted">最多 3 图</span>
                    )}
                  </span>
                  <span className="sfc-model-price tnum">
                    {priceText}
                    {m.pricing?.mode === 'quote' && m.pricing.note ? ` · ${m.pricing.note}` : ''}
                  </span>
                </span>
              </button>
            )
          })}
        </div>
      )}
    </fieldset>
  )
}

const ASPECT_LABELS: Record<FlowAspect, string> = {
  '16:9': '横屏 16:9',
  '9:16': '竖屏 9:16',
  '1:1': '方形 1:1',
  '4:3': '4:3',
  '3:4': '3:4',
}

const ASPECT_BOX: Record<FlowAspect, [number, number]> = {
  '16:9': [16, 9],
  '9:16': [9, 16],
  '1:1': [12, 12],
  '4:3': [14, 10.5],
  '3:4': [10.5, 14],
}

export function AspectSelector(props: {
  kind: 'image' | 'video'
  aspect: FlowAspect
  disabled: boolean
  onSelect: (aspect: FlowAspect) => void
}) {
  const { kind, aspect, disabled, onSelect } = props
  const list = kind === 'image' ? IMAGE_ASPECTS : VIDEO_ASPECTS
  return (
    <fieldset className="sfc-section" aria-label="画幅比例" disabled={disabled}>
      <div className="sfc-section-head">
        <legend className="sfc-label">画幅比例</legend>
        <span className="sfc-hint">{kind === 'image' ? '支持 5 种比例' : '视频仅支持横竖屏'}</span>
      </div>
      <div className="sfc-aspect-row">
        {list.map((ratio) => {
          const [w, h] = ASPECT_BOX[ratio]
          return (
            <button
              key={ratio}
              type="button"
              className="sfc-pill sfc-aspect-btn"
              aria-pressed={aspect === ratio}
              onClick={() => onSelect(ratio)}
            >
              <span
                className="sfc-aspect-icon"
                aria-hidden="true"
                style={{ width: `${w}px`, height: `${h}px` }}
              />
              <span className="tnum">{ASPECT_LABELS[ratio]}</span>
            </button>
          )
        })}
      </div>
    </fieldset>
  )
}

export function DurationField(props: {
  model: ProviderModel | null
  durationSec: number
  spec: DurationSpec
  maxCredits: number | null
  disabled: boolean
  onChange: (sec: number) => void
}) {
  const { model, durationSec, spec, maxCredits, disabled, onChange } = props
  const rangeId = useId()
  const step = isVeoModel(model?.id ?? '') ? 2 : 1
  const pricing = model?.pricing
  const note =
    pricing?.mode === 'per_second' && maxCredits !== null
      ? `${durationSec} 秒 × ${formatCredits(pricing.creditsPerSec)} = ${formatCredits(maxCredits)} 积分`
      : pricing?.mode === 'quote' && maxCredits !== null
        ? `报价上限 ≤${formatCredits(maxCredits)} 积分`
        : `${durationSec} 秒`

  return (
    <div className="sfc-section">
      <div className="sfc-section-head">
        <label className="sfc-label" htmlFor={rangeId}>
          视频时长{step === 2 ? '（4、6、8 秒）' : spec.max === 10 ? '（带尾帧最长 10 秒）' : ''}
        </label>
        <span className="sfc-hint tnum">{note}</span>
      </div>
      <div className="sfc-duration-box">
        <button
          type="button"
          className="sfc-step-btn"
          aria-label={`减少 ${step} 秒`}
          disabled={disabled || durationSec <= spec.min}
          onClick={() => onChange(clampInt(durationSec - step, spec.min, spec.max))}
        >
          <Minus size={14} aria-hidden="true" />
        </button>
        <div className="sfc-slider-wrap">
          <input
            id={rangeId}
            type="range"
            aria-label="视频时长（秒）"
            min={spec.min}
            max={spec.max}
            step={step}
            value={durationSec}
            disabled={disabled}
            onChange={(e) => onChange(clampInt(Number(e.target.value), spec.min, spec.max))}
          />
          <div className="sfc-slider-scale tnum" aria-hidden="true">
            <span>{durationSec !== spec.min && spec.min + ' 秒'}</span>
            <strong>{durationSec} 秒</strong>
            <span>{durationSec !== spec.max && spec.max + ' 秒'}</span>
          </div>
        </div>
        <button
          type="button"
          className="sfc-step-btn"
          aria-label={`增加 ${step} 秒`}
          disabled={disabled || durationSec >= spec.max}
          onClick={() => onChange(clampInt(durationSec + step, spec.min, spec.max))}
        >
          <Plus size={14} aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}

export function ShotBindingField(props: {
  shots: readonly StudioShot[]
  validSelected: readonly string[]
  boundShotId: string | undefined
  boundShotInvalid: boolean
  disabled: boolean
  onChange: (shotId: string | undefined) => void
}) {
  const { shots, validSelected, boundShotId, boundShotInvalid, disabled, onChange } = props
  const shotById = new Map(shots.map((s) => [s.id, s]))
  const candidateIds: string[] = [...validSelected]
  if (boundShotId && shotById.has(boundShotId) && !candidateIds.includes(boundShotId)) {
    candidateIds.unshift(boundShotId)
  }

  return (
    <fieldset className="sfc-section" aria-label="关联镜头" disabled={disabled}>
      <div className="sfc-section-head">
        <legend className="sfc-label">关联镜头（可选）</legend>
        <span className="sfc-hint">
          {validSelected.length > 1
            ? `画布已选 ${validSelected.length} 镜，仅可绑定 1 个`
            : candidateIds.length > 0
              ? '最多绑定 1 个选中镜头'
              : '未选中镜头'}
        </span>
      </div>
      <div className="sfc-shot-card">
        <div className="sfc-shot-pills">
          <button
            type="button"
            className="sfc-pill sfc-shot-pill"
            aria-pressed={!boundShotId}
            onClick={() => onChange(undefined)}
          >
            不绑定镜头
          </button>
          {candidateIds.map((id) => {
            const shot = shotById.get(id)
            if (!shot) return null
            const active = boundShotId === id
            return (
              <button
                key={id}
                type="button"
                className="sfc-pill sfc-shot-pill"
                aria-pressed={active}
                title={shotLabel(shot)}
                onClick={() => onChange(id)}
              >
                <Clapperboard size={13} aria-hidden="true" />
                <span>{shotNumber(shot.ordinal)}</span>
              </button>
            )
          })}
        </div>
        {boundShotInvalid && (
          <div className="sfc-inline-warn" role="alert">
            <span>绑定的镜头已不存在，请取消绑定或重新选择。</span>
            <button
              type="button"
              className="st-btn st-btn-sm"
              disabled={disabled}
              onClick={() => onChange(undefined)}
            >
              取消绑定
            </button>
          </div>
        )}
        <p className="sfc-policy-note">
          生成结果仅保存为参考素材，不会直接采用或替换当前镜头版本。
        </p>
      </div>
    </fieldset>
  )
}
