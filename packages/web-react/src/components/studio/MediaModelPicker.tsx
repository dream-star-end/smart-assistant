import type { ProjectDraft } from '../../lib/studio/api'
import { formatModelPricing } from '../../lib/studio/format'
import type { ProviderInfo, StudioProject } from '../../lib/studio/types'
import { Select } from '../ui'

interface Choice {
  value: string
  label: string
  disabled?: boolean
  provider: string | null
  model: string | null
}

const STATE_LABEL = { ready: '', offline: '暂时不可用', disabled: '已停用', unconfigured: '未配置' }

/** One catalog for the compact plan selector and the image studio's expanded model list. */
export function MediaModelPicker(props: {
  kind: 'image' | 'video'
  providers: ProviderInfo[]
  project: StudioProject
  saving: boolean
  onSave: (patch: ProjectDraft) => void
  expanded?: boolean
}) {
  const { kind, project, providers } = props
  const op = kind === 'image' ? 'image.generate' : 'video.from_image'
  const provider = project.settings[`${kind}Provider`]
  const model = project.settings[`${kind}Model`]
  const preferredProvider = typeof provider === 'string' ? provider : null
  const preferredModel = typeof model === 'string' ? model : null
  const value =
    preferredProvider || preferredModel
      ? JSON.stringify([preferredProvider, preferredModel])
      : 'auto'
  const choices: Choice[] = []
  let preview: string | undefined
  for (const p of providers) {
    const available = p.state === 'ready' ? p.models.filter((m) => m.ops.includes(op)) : []
    const defaultModel = available.find((m) => m.isDefault) ?? available[0]
    for (const m of p.models) {
      const state = STATE_LABEL[p.state] || (!m.ops.includes(op) ? '不支持此生成方式' : '')
      const label = [p.label, m.label, formatModelPricing(m.pricing, kind), state]
        .filter(Boolean)
        .join(' · ')
      if (!preview && m === defaultModel) preview = label
      choices.push({
        value: JSON.stringify([p.id, m.id]),
        label,
        disabled: Boolean(state),
        provider: p.id,
        model: m.id,
      })
    }
    if (!p.models.length) {
      choices.push({
        value: JSON.stringify([p.id]),
        label: `${p.label} ${STATE_LABEL[p.state] || '没有可用模型'}`,
        disabled: true,
        provider: p.id,
        model: null,
      })
    }
  }
  const offline = providers.find((p) => p.state === 'offline')
  const automatic = preview ?? (offline ? `${offline.label} 暂时不可用` : '没有可用模型')
  // A saved model can disappear from /providers. Never silently display or persist a different one.
  if (value !== 'auto' && !choices.some((c) => c.value === value)) {
    const label =
      preferredProvider && preferredModel
        ? `${preferredProvider} · ${preferredModel}（已不可用）`
        : `${preferredProvider ?? '自动选择服务商'} · ${preferredModel ?? '默认模型'}`
    choices.push({
      value,
      label,
      disabled: true,
      provider: preferredProvider,
      model: preferredModel,
    })
  }
  if (!choices.length)
    return props.expanded ? (
      <p className="st-cap">图片生成未配置。管理员配置好服务商后，模型会出现在这里。</p>
    ) : (
      <span className="st-chip">未配置</span>
    )
  const autoLabel = props.expanded ? '自动选择' : `自动 · ${automatic}`
  choices.unshift({ value: 'auto', label: autoLabel, provider: null, model: null })
  const locked = project.status !== 'draft' || props.saving
  const pick = (next: string) => {
    const c = choices.find((item) => item.value === next)
    if (locked || !c || c.disabled || next === value) return
    props.onSave(
      kind === 'image'
        ? { imageProvider: c.provider, imageModel: c.model }
        : { videoProvider: c.provider, videoModel: c.model },
    )
  }
  const label = kind === 'image' ? '图片模型' : '视频模型'
  return props.expanded ? (
    <fieldset aria-label={label} disabled={locked}>
      {choices.map((c) => (
        <button
          key={c.value}
          type="button"
          className={`st-card st-model-row w-full text-left${value === c.value ? ' on' : ''}`}
          disabled={c.disabled}
          title={c.label}
          aria-pressed={value === c.value}
          onClick={() => pick(c.value)}
        >
          <span className="st-radio" aria-hidden="true" />
          <span>{c.label}</span>
        </button>
      ))}
    </fieldset>
  ) : (
    <Select
      aria-label={label}
      inputSize="sm"
      selectClassName="h-auto min-h-9 py-1.5 [&_.truncate]:whitespace-normal"
      contentClassName="[&_[role=option]_.truncate]:whitespace-normal"
      value={value}
      options={choices}
      disabled={locked}
      onValueChange={pick}
    />
  )
}
