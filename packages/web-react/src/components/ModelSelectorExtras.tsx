import type {
  ContextTierFamily,
  CursorContextTier,
  CursorEngineFamilyId,
  PlatformReasoningEffort,
  ServiceTier,
} from '@openclaude/protocol/browser'
import { Info, Zap } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import {
  ADVISOR_ENABLED_HINT,
  ADVISOR_PARENT_BLOCK_REASON,
  ADVISOR_UNAVAILABLE_REASON,
  SWARM_UNSUPPORTED_REASON,
  advisorParentCapabilityAllowed,
  type AdvisorModelOption,
  type CollabMode,
} from '../lib/collaborationConfig'
import {
  GROK_BUILD_FAST_MODEL_ID,
  GROK_BUILD_MODEL_ID,
  contextFamilyHasLong,
  contextFamilyHasStandard,
  cursorFamilyHasFast,
  cursorFamilyHasStandard,
  cursorPickerDef,
  grokBuildFastSelected,
  modelCostLabel,
} from '../lib/cursorModelPicker'
import type { PreferenceEffort } from '../lib/modelPreferences'
import { PRODUCT_CAPABILITIES } from '../lib/productCapabilities'
import type { PublicModel } from '../lib/types'
import { cn } from '../lib/utils'
import { EFFORT_OPTIONS } from './settings/effortOptions'
import { Checkbox, Select, Tooltip } from './ui'
import { SteppedLevelSlider, type SteppedLevelOption } from './ui/SteppedLevelSlider'
import { SolarIcon } from './ui/SolarIcons'
import { ModelFamilyIcon, type ModelFamilyKind, detectModelFamily } from './ui/ModelFamilyIcons'

const TEAM_MODE_SUMMARY = '当前模型任队长，自动跨家族审议并委派已安装专家。'
const TEAM_MODE_DETAIL =
  '开启后以当前所选模型任队长，自动跨家族审议并按需委派已安装专家组队协作。每次委派按对应专家的模型计费。'
const ADVISOR_MODE_SUMMARY = '顾问只出主意不改文件，主模型验证后交付，按实际顾问型号计费。'
const ADVISOR_MODE_DETAIL =
  '顾问只出主意，不能改文件、跑命令或再派人。主模型必须用证据验证建议后再交付。用户说不要改文件时，这一轮主模型也不会写。此时只用只读工具验证并在回复中交付。咨询按实际顾问型号计费，不承诺更省。'

const COLLAB_MODE_LABELS: Record<CollabMode, string> = {
  solo: '单人',
  advisor: '顾问',
  team: '团队',
  swarm: '蜂群',
}

function CollabModeHint({
  summary,
  detail,
  detailLabel,
}: {
  summary: string
  detail: string
  detailLabel: string
}) {
  return (
    <div className="flex items-start gap-1.5 px-1 text-caption leading-snug text-muted">
      <span className="min-w-0 flex-1">{summary}</span>
      <Tooltip content={detail} side="top">
        <button
          type="button"
          aria-label={detailLabel}
          className="inline-flex size-4 shrink-0 items-center justify-center rounded text-faint outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-8"
        >
          <Info size={13} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </Tooltip>
    </div>
  )
}

export type ExtrasLayout = 'dock' | 'column' | 'tab'

export type ModelDisplayTag = {
  label: string
  tone: 'info' | 'accent' | 'neutral'
}

export type ParsedModelDisplay = {
  raw: string
  cleanName: string
  tags: ModelDisplayTag[]
}

const TRAILING_PAREN_RE = /\s*(?:\(([^()]+)\)|（([^（）]+)）)\s*$/
const TRAILING_MODE_WORD_RE = /\s+(远端|编排)\s*$/

/**
 * 清洗模型展示名中的高频冗余平台后缀（如 `(Antigravity)`）与末尾渠道/模式字样，
 * 提炼为干净主名 + 轻巧微标签；原始全名保留于 `raw` 供 `title` 与 `sr-only` 兼容检索。
 */
export function parseModelDisplayMeta(
  rawLabel: string,
  modelId?: string,
  familyHint?: ModelFamilyKind,
): ParsedModelDisplay {
  const raw = rawLabel
  let text = rawLabel.trim()
  const tags: ModelDisplayTag[] = []
  const seen = new Set<string>()
  const pushTag = (label: string, tone: ModelDisplayTag['tone']) => {
    if (!label || seen.has(label)) return
    seen.add(label)
    tags.push({ label, tone })
  }

  for (let i = 0; i < 3; i += 1) {
    const paren = TRAILING_PAREN_RE.exec(text)
    if (paren) {
      const inner = (paren[1] ?? paren[2] ?? '').trim()
      const candidate = text.slice(0, paren.index).trim()
      if (!candidate) break
      text = candidate
      const lower = inner.toLowerCase()
      if (lower === 'antigravity') {
        // 平台默认通道刷屏后缀直接静默清洗，不再重复渲染徽章
      } else if (lower === 'remote' || inner === '远端') {
        pushTag('远端', 'info')
      } else if (lower === 'orchestrator' || inner === '编排') {
        pushTag('编排', 'accent')
      } else {
        pushTag(inner, 'neutral')
      }
      continue
    }
    const modeWord = TRAILING_MODE_WORD_RE.exec(text)
    if (modeWord) {
      const candidate = text.slice(0, modeWord.index).trim()
      if (!candidate) break
      text = candidate
      if (modeWord[1] === '远端') pushTag('远端', 'info')
      else if (modeWord[1] === '编排') pushTag('编排', 'accent')
      continue
    }
    break
  }

  const family = familyHint ?? detectModelFamily(`${modelId ?? ''} ${rawLabel}`)
  if (family === 'orchestrator') {
    pushTag('编排', 'accent')
  }

  return {
    raw,
    cleanName: text || rawLabel,
    tags,
  }
}

export function ModelNameWithTags({
  rawLabel,
  modelId,
  family,
  className,
}: {
  rawLabel: string
  modelId?: string
  family?: ModelFamilyKind
  className?: string
}) {
  const { cleanName, tags } = parseModelDisplayMeta(rawLabel, modelId, family)
  const hasCleanedDiff = cleanName !== rawLabel
  return (
    <span className={cn('flex min-w-0 items-center gap-1.5', className)} title={rawLabel}>
      {hasCleanedDiff ? (
        <>
          <span className="sr-only">{rawLabel}</span>
          <span aria-hidden="true" className="truncate">
            {cleanName}
          </span>
        </>
      ) : (
        <span className="truncate">{cleanName}</span>
      )}
      {tags.map((tag) => (
        <span
          key={tag.label}
          aria-hidden="true"
          data-model-tag={tag.label}
          className={cn(
            'inline-flex shrink-0 items-center rounded-full px-1.5 py-px text-micro font-medium leading-tight',
            tag.tone === 'info' && 'model-picker-tag-info',
            tag.tone === 'accent' && 'model-picker-tag-accent',
            tag.tone === 'neutral' && 'model-picker-tag-neutral',
          )}
        >
          {tag.label}
        </span>
      ))}
    </span>
  )
}

export function CostMark({
  model,
  multiplier = 1,
  className,
}: {
  model?: { cost_x?: number }
  multiplier?: number
  className?: string
}) {
  const label = modelCostLabel(model, multiplier)
  if (!label) return null
  return (
    <span
      className={cn(
        'model-picker-cost-pill inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-caption font-medium tabular-nums text-muted',
        className,
      )}
    >
      {label}
    </span>
  )
}

function SectionHeading({
  title,
  icon,
  summary,
  summaryAccent,
  compact,
}: {
  title: string
  icon?: ReactNode
  summary: ReactNode
  summaryAccent?: boolean
  compact?: boolean
}) {
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2 px-1 text-caption font-semibold tracking-wide text-faint',
        compact ? 'pb-1.5' : 'pb-2',
      )}
    >
      {icon ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {icon}
          <span className="truncate">{title}</span>
        </span>
      ) : (
        <span className="truncate">{title}</span>
      )}
      <span
        className={cn(
          'shrink-0 whitespace-nowrap rounded-full px-2 py-px text-caption font-medium tabular-nums transition-colors',
          summaryAccent
            ? 'bg-accent-soft text-accent ring-1 ring-inset ring-accent/25'
            : 'model-picker-cost-pill text-muted',
        )}
      >
        {summary}
      </span>
    </div>
  )
}

export type ModelSelectorExtrasProps = {
  layout: ExtrasLayout
  models: PublicModel[]
  selected?: PublicModel
  selectedId?: string
  label: string
  tierLabel: string | null
  effectiveMultiplier: number
  selectedCursor: ReturnType<typeof cursorPickerDef>
  cursorMembers: PublicModel[]
  cursorEfforts: readonly PlatformReasoningEffort[]
  showCursorEffort: boolean
  showCursorFast: boolean
  showGrokFast: boolean
  showServiceTiers: boolean
  availableServiceTiers: readonly ServiceTier[]
  effectiveServiceTier: ServiceTier | null
  fastTierMult: number
  ultraTierMult: number
  showCursorContextTier: boolean
  activeCursorContextTier: CursorContextTier
  showContextTier: boolean
  selectedContext: ContextTierFamily | null | undefined
  contextMembers: PublicModel[]
  showPlatformEffort: boolean
  effortSupported?: readonly string[]
  effortActive?: PreferenceEffort | null
  showCollabMode?: boolean
  collabMode?: CollabMode
  advisorModels?: readonly AdvisorModelOption[]
  advisorModel?: string | null
  advisorUnavailableReason?: string
  advisorConsultParents?: readonly string[]
  advisorConsultParentReason?: string
  advisorConsultAllowed?: boolean
  parentEngine?: string | null
  collabAsDefault?: boolean
  collabSaveError?: string | null
  swarmSupported?: boolean
  showSwarmMode?: boolean
  swarmMode?: boolean
  swarmRunning?: boolean
  onOpenChange: (open: boolean) => void
  onRememberAndSelect: (id: string) => void
  onSelectCursor: (
    family: CursorEngineFamilyId,
    members: PublicModel[],
    next?: { effort?: PlatformReasoningEffort | null; fast?: boolean },
  ) => void
  onSelectContext: (
    spec: ContextTierFamily,
    members: PublicModel[],
    next?: { longContext?: boolean },
  ) => Promise<void>
  onSelectEffort?: (value: PreferenceEffort | null) => void
  onSelectContextTier?: (tier: CursorContextTier) => void
  onSelectServiceTier?: (tier: ServiceTier | null) => void
  onSelectCollabMode?: (mode: CollabMode) => void
  onSelectAdvisorModel?: (id: string) => void
  onCollabAsDefaultChange?: (v: boolean) => void
  onSelectSwarmMode?: (enabled: boolean) => void
}

function computeExtrasSpeedSummary(opts: {
  showCursorFast: boolean
  selectedCursor: ModelSelectorExtrasProps['selectedCursor']
  showGrokFast: boolean
  selectedId: string | undefined
  showServiceTiers: boolean
  effectiveServiceTier: ModelSelectorExtrasProps['effectiveServiceTier']
  fastTierMult: number
  ultraTierMult: number
}): string | null {
  if (opts.showCursorFast && opts.selectedCursor) return opts.selectedCursor.fast ? 'Fast' : '标准'
  if (opts.showGrokFast) return grokBuildFastSelected(opts.selectedId) ? 'Fast' : '标准'
  if (!opts.showServiceTiers) return null
  if (opts.effectiveServiceTier === 'ultrafast') return `Ultrafast (${opts.ultraTierMult}×)`
  if (opts.effectiveServiceTier === 'fast') return `Fast (${opts.fastTierMult}×)`
  return '标准'
}

function CollaborationExtrasSection({
  compact,
  showCollabMode,
  collabMode,
  advisorModels = [],
  advisorModel,
  advisorUnavailableReason,
  advisorConsultParents = [],
  advisorConsultParentReason,
  advisorConsultAllowed,
  parentEngine,
  collabAsDefault,
  collabSaveError,
  swarmSupported = false,
  showSwarmMode,
  swarmMode,
  swarmRunning,
  onSelectCollabMode,
  onSelectAdvisorModel,
  onCollabAsDefaultChange,
  onSelectSwarmMode,
}: {
  compact: boolean
  showCollabMode: boolean
  collabMode?: CollabMode
  advisorModels?: readonly AdvisorModelOption[]
  advisorModel?: string | null
  advisorUnavailableReason?: string
  advisorConsultParents?: readonly string[]
  advisorConsultParentReason?: string
  advisorConsultAllowed?: boolean
  parentEngine?: string | null
  collabAsDefault?: boolean
  collabSaveError?: string | null
  swarmSupported?: boolean
  showSwarmMode: boolean
  swarmMode: boolean
  swarmRunning: boolean
  onSelectCollabMode?: (mode: CollabMode) => void
  onSelectAdvisorModel?: (id: string) => void
  onCollabAsDefaultChange?: (v: boolean) => void
  onSelectSwarmMode?: (enabled: boolean) => void
}) {
  const [previewLabel, setPreviewLabel] = useState<string | null>(null)
  const advisorSelectId = useId()

  if (showCollabMode && onSelectCollabMode) {
    const mode: CollabMode = collabMode ?? (swarmMode ? 'swarm' : 'solo')
    const advisorBlocked = !advisorParentCapabilityAllowed({
      parentEngine,
      advisorConsultParents,
      advisorConsultAllowed,
    })
    const advisorBlockReason = advisorConsultParentReason || ADVISOR_PARENT_BLOCK_REASON
    const advisorDisabled = advisorBlocked || advisorModels.length === 0
    const advisorDisabledReason = advisorBlocked
      ? advisorBlockReason
      : advisorUnavailableReason || ADVISOR_UNAVAILABLE_REASON
    const swarmDisabled = !swarmSupported

    const segBtnClass = (active: boolean, isSolo = false) =>
      cn(
        'oc-btn-tactile oc-spring-press inline-flex min-h-8 items-center justify-center gap-1 rounded-sm px-1.5 py-1 text-caption font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45 [@media(hover:none)]:min-h-10',
        active
          ? cn('oc-segmented-thumb font-semibold', isSolo ? 'text-fg' : 'text-accent')
          : 'text-muted hover:text-fg',
      )

    return (
      <div data-testid="model-picker-collab-section" className="space-y-2">
        <SectionHeading
          title="协作方式"
          summary={COLLAB_MODE_LABELS[mode]}
          summaryAccent={mode !== 'solo'}
          compact={compact}
        />
        <fieldset
          aria-label="协作方式"
          data-testid="model-picker-collab-segments"
          className="oc-surface-recessed m-0 grid min-w-0 grid-cols-4 gap-1 rounded-md border-0 p-1"
        >
          <button
            type="button"
            aria-pressed={mode === 'solo'}
            title="主模型独立完成"
            data-collab-mode="solo"
            data-swarm-mode="solo"
            onClick={() => onSelectCollabMode('solo')}
            className={segBtnClass(mode === 'solo', true)}
          >
            <span className="truncate">单人</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === 'advisor'}
            disabled={advisorDisabled}
            title={advisorDisabled ? advisorDisabledReason : ADVISOR_ENABLED_HINT}
            data-collab-mode="advisor"
            data-product-feature={PRODUCT_CAPABILITIES.advisorMode.id}
            data-product-control
            onClick={() => {
              if (advisorDisabled) return
              onSelectCollabMode('advisor')
            }}
            className={segBtnClass(mode === 'advisor')}
          >
            <SolarIcon name="advisor" size={12} tone={mode === 'advisor' ? 'inherit' : 'semantic'} />
            <span className="truncate">顾问</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === 'team'}
            title={TEAM_MODE_SUMMARY}
            data-collab-mode="team"
            data-product-feature={PRODUCT_CAPABILITIES.teamMode.id}
            data-product-control
            onClick={() => onSelectCollabMode('team')}
            className={segBtnClass(mode === 'team')}
          >
            <SolarIcon name="team" size={12} tone={mode === 'team' ? 'inherit' : 'semantic'} />
            <span className="truncate">团队</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === 'swarm'}
            disabled={swarmDisabled}
            title={
              swarmDisabled
                ? SWARM_UNSUPPORTED_REASON
                : '主控重推理统筹，侦察/校验自动分层轻量快模省配额'
            }
            data-collab-mode="swarm"
            data-swarm-mode="swarm"
            onClick={() => {
              if (swarmDisabled) return
              onSelectCollabMode('swarm')
            }}
            className={segBtnClass(mode === 'swarm')}
          >
            <SolarIcon name="swarm" size={12} tone={mode === 'swarm' ? 'inherit' : 'semantic'} />
            <span className="truncate">蜂群</span>
          </button>
        </fieldset>

        {mode === 'solo' && !compact && (
          <p className="px-1 text-caption leading-snug text-muted">
            主模型独立完成。
          </p>
        )}

        {mode === 'advisor' && (
          <div className="space-y-1.5" data-testid="model-picker-advisor-panel">
            {advisorModels.length > 0 ? (
              <label htmlFor={advisorSelectId} className="block px-1 text-caption leading-snug text-muted">
                顾问型号
                {advisorModel && !advisorModels.some((row) => row.id === advisorModel) ? (
                  <span className="mt-1 block text-warning">
                    已配置的顾问 {advisorModel} 当前不可用，请重新选择。不会自动改成别的型号。
                  </span>
                ) : null}
                <Select
                  id={advisorSelectId}
                  className="mt-1"
                  inputSize="sm"
                  value={
                    advisorModel && advisorModels.some((row) => row.id === advisorModel)
                      ? advisorModel
                      : ''
                  }
                  placeholder={
                    advisorModel && !advisorModels.some((row) => row.id === advisorModel)
                      ? '请重新选择顾问型号'
                      : '选择顾问型号'
                  }
                  onValueChange={(id) => {
                    if (id) onSelectAdvisorModel?.(id)
                  }}
                  options={advisorModels.map((row) => ({
                    value: row.id,
                    label: `${row.label}（${row.engine}）`,
                  }))}
                  data-product-control
                  aria-label="选择顾问型号"
                />
              </label>
            ) : (
              <span className="block px-1 text-caption leading-snug text-warning">
                {advisorUnavailableReason || ADVISOR_UNAVAILABLE_REASON}
              </span>
            )}
            <CollabModeHint
              summary={ADVISOR_MODE_SUMMARY}
              detail={ADVISOR_MODE_DETAIL}
              detailLabel="查看顾问模式详细说明"
            />
          </div>
        )}

        {mode === 'team' && (
          <CollabModeHint
            summary={TEAM_MODE_SUMMARY}
            detail={TEAM_MODE_DETAIL}
            detailLabel="查看团队模式详细说明"
          />
        )}

        {mode === 'swarm' &&
          (swarmSupported ? (
            <p
              data-testid="model-picker-swarm-tiering-hint"
              className="px-1 text-caption leading-relaxed text-muted"
            >
              {compact
                ? '主控重推理统筹，侦察/校验分层轻量快模省配额，按各成员档位实扣。'
                : '多智能体并行拆解与讨论板；主控重推理统筹，侦察/校验自动分层轻量快模省配额，按各成员档位实扣。'}
            </p>
          ) : (
            <p
              data-testid="model-picker-swarm-unsupported-hint"
              className="px-1 text-caption leading-relaxed text-warning"
            >
              {SWARM_UNSUPPORTED_REASON}；当前发送将按单人模式处理。
            </p>
          ))}

        {swarmRunning && (
          <p
            data-testid="model-picker-swarm-running-hint"
            className="px-1 text-caption leading-relaxed text-muted"
          >
            当前蜂群运行中；切回单人将在下一条消息生效，不影响看板查看。
          </p>
        )}

        {onCollabAsDefaultChange && (
          <div className="px-1 pt-0.5">
            <Checkbox
              checked={!!collabAsDefault}
              onChange={(e) => onCollabAsDefaultChange(e.target.checked)}
              data-product-control
              label="同时设为新对话的默认协作方式"
              className="items-center text-caption text-muted"
            />
          </div>
        )}

        {collabSaveError && (
          <p role="alert" className="px-1 text-caption leading-snug text-danger">
            {collabSaveError}
          </p>
        )}
      </div>
    )
  }

  if (showSwarmMode && onSelectSwarmMode) {
    const swarmOptions: SteppedLevelOption<'solo' | 'swarm'>[] = [
      {
        value: 'solo',
        label: '单人',
        summaryLabel: '单人',
        dataAttrs: { 'data-swarm-mode': 'solo' },
      },
      {
        value: 'swarm',
        label: (
          <span className="inline-flex items-center gap-1">
            <SolarIcon name="swarm" size={12} tone={swarmMode ? 'inherit' : 'semantic'} />
            <span>蜂群</span>
          </span>
        ),
        summaryLabel: '蜂群',
        title: '主控重推理统筹，侦察/校验自动分层轻量快模省配额',
        dataAttrs: { 'data-swarm-mode': 'swarm' },
      },
    ]
    return (
      <div data-testid="model-picker-swarm-section">
        <SectionHeading
          title="协作方式"
          summary={previewLabel ?? (swarmMode ? '蜂群' : '单人')}
          summaryAccent={previewLabel ? previewLabel === '蜂群' : swarmMode}
          compact={compact}
        />
        {!compact && (
          <p data-testid="model-picker-swarm-tiering-hint" className="px-1 pb-2 text-caption leading-relaxed text-muted">
            多智能体并行拆解与讨论板；主控重推理统筹，侦察/校验自动分层轻量快模省配额，按各成员档位实扣。
          </p>
        )}
        <SteppedLevelSlider
          ariaLabel="协作方式"
          compact={compact}
          options={swarmOptions}
          value={swarmMode ? 'swarm' : 'solo'}
          onPreviewChange={(opt) => setPreviewLabel(opt?.summaryLabel ?? null)}
          onChange={(next) => onSelectSwarmMode(next === 'swarm')}
          testId="model-picker-swarm-slider"
        />
        {compact && swarmMode && (
          <p data-testid="model-picker-swarm-tiering-hint" className="mt-1.5 px-1 text-caption leading-relaxed text-muted">
            主控重推理统筹，侦察/校验分层轻量快模省配额，按各成员档位实扣。
          </p>
        )}
        {swarmRunning && (
          <p data-testid="model-picker-swarm-running-hint" className="mt-1.5 px-1 text-caption leading-relaxed text-muted">
            当前蜂群运行中；切回单人将在下一条消息生效，不影响看板查看。
          </p>
        )}
      </div>
    )
  }
  return null
}

/**
 * 模型执行参数区块（速度档位 / 上下文 / 思考档位 + 当前档位倍率摘要）。
 * 统一承载手机 BottomSheet 底部参数坞、平板/桌面双栏右栏与矮屏 2-Tab 参数页，
 * 严守 V5 显式可控红线（永不黑盒折叠或隐藏倍率）。
 */
export function ModelSelectorExtras({
  layout,
  models,
  selected,
  selectedId,
  label,
  tierLabel,
  effectiveMultiplier,
  selectedCursor,
  cursorMembers,
  cursorEfforts,
  showCursorEffort,
  showCursorFast,
  showGrokFast,
  showServiceTiers,
  availableServiceTiers,
  effectiveServiceTier,
  fastTierMult,
  ultraTierMult,
  showCursorContextTier,
  activeCursorContextTier,
  showContextTier,
  selectedContext,
  contextMembers,
  showPlatformEffort,
  effortSupported,
  effortActive,
  showCollabMode = false,
  collabMode,
  advisorModels,
  advisorModel,
  advisorUnavailableReason,
  advisorConsultParents,
  advisorConsultParentReason,
  advisorConsultAllowed,
  parentEngine,
  collabAsDefault,
  collabSaveError,
  swarmSupported = false,
  showSwarmMode = false,
  swarmMode = false,
  swarmRunning = false,
  onOpenChange,
  onRememberAndSelect,
  onSelectCursor,
  onSelectContext,
  onSelectEffort,
  onSelectContextTier,
  onSelectServiceTier,
  onSelectCollabMode,
  onSelectAdvisorModel,
  onCollabAsDefaultChange,
  onSelectSwarmMode,
}: ModelSelectorExtrasProps) {
  const [speedPreview, setSpeedPreview] = useState<string | null>(null)
  const [contextPreview, setContextPreview] = useState<string | null>(null)
  const [effortPreview, setEffortPreview] = useState<string | null>(null)

  const compact = layout === 'dock'
  const cursorStdMember = selectedCursor
    ? cursorMembers.find((m) => {
        const def = cursorPickerDef(m)
        return def && def.effort === selectedCursor.effort && !def.fast
      })
    : undefined
  const cursorFastMember = selectedCursor
    ? cursorMembers.find((m) => {
        const def = cursorPickerDef(m)
        return def && def.effort === selectedCursor.effort && def.fast
      })
    : undefined

  const speedSummary = computeExtrasSpeedSummary({
    showCursorFast,
    selectedCursor,
    showGrokFast,
    selectedId,
    showServiceTiers,
    effectiveServiceTier,
    fastTierMult,
    ultraTierMult,
  })
  const speedActive =
    (showCursorFast && Boolean(selectedCursor?.fast)) ||
    (showGrokFast && grokBuildFastSelected(selectedId)) ||
    (showServiceTiers && effectiveServiceTier !== null)
  const speedDisplay = speedPreview ?? speedSummary
  const speedDisplayAccent = speedPreview ? speedPreview !== '标准' : speedActive
  const speedIcon = (
    <Zap
      size={13}
      strokeWidth={2}
      aria-hidden="true"
      className={cn(
        'shrink-0 transition-colors',
        speedDisplayAccent ? 'fill-current text-accent' : 'text-faint',
      )}
    />
  )

  const activeCostLabel = modelCostLabel(selected, effectiveMultiplier)
  const selectedFamily = detectModelFamily(`${selectedId ?? ''} ${label}`)
  const summaryDisplay = parseModelDisplayMeta(label, selectedId, selectedFamily)

  const cursorFastOptions: SteppedLevelOption<'standard' | 'fast'>[] =
    showCursorFast && selectedCursor
      ? [
          {
            value: 'standard',
            label: '标准',
            summaryLabel: '标准',
            subLabel: modelCostLabel(cursorStdMember) || undefined,
            disabled: !cursorFamilyHasStandard(cursorMembers, selectedCursor.effort),
            dataAttrs: { 'data-fast': 'false' },
          },
          {
            value: 'fast',
            label: 'Fast',
            summaryLabel: 'Fast',
            subLabel: modelCostLabel(cursorFastMember) || undefined,
            disabled: !cursorFamilyHasFast(cursorMembers, selectedCursor.effort),
            dataAttrs: { 'data-fast': 'true' },
          },
        ]
      : []

  const grokFastOptions: SteppedLevelOption<'standard' | 'fast'>[] = showGrokFast
    ? [
        {
          value: 'standard',
          label: '标准',
          summaryLabel: '标准',
          subLabel:
            modelCostLabel(models.find((model) => model.id === GROK_BUILD_MODEL_ID)) || undefined,
          dataAttrs: { 'data-fast': 'false' },
        },
        {
          value: 'fast',
          label: 'Fast',
          summaryLabel: 'Fast',
          subLabel:
            modelCostLabel(models.find((model) => model.id === GROK_BUILD_FAST_MODEL_ID)) ||
            undefined,
          dataAttrs: { 'data-fast': 'true' },
        },
      ]
    : []

  const serviceTierOptions: SteppedLevelOption<'standard' | 'fast' | 'ultrafast'>[] =
    showServiceTiers && onSelectServiceTier
      ? (() => {
          const stdCost = modelCostLabel(selected, 1)
          const fastCost = modelCostLabel(selected, fastTierMult)
          const ultraCost = modelCostLabel(selected, ultraTierMult)
          const items: SteppedLevelOption<'standard' | 'fast' | 'ultrafast'>[] = [
            {
              value: 'standard',
              label: '标准',
              summaryLabel: '标准',
              subLabel: stdCost || undefined,
              dataAttrs: {
                'data-gpt-fast': 'false',
                'data-service-tier': 'standard',
              },
            },
            {
              value: 'fast',
              label: 'Fast',
              summaryLabel: `Fast (${fastTierMult}×)`,
              subLabel: fastCost ? `${fastTierMult}× · ${fastCost}` : `${fastTierMult}×`,
              srNote: `按 ${fastTierMult}× 计费`,
              title: `Fast（更快，按 ${fastTierMult}× 计费）`,
              dataAttrs: {
                'data-gpt-fast': 'true',
                'data-service-tier': 'fast',
              },
            },
          ]
          if (availableServiceTiers.includes('ultrafast')) {
            items.push({
              value: 'ultrafast',
              label: 'Ultrafast',
              summaryLabel: `Ultrafast (${ultraTierMult}×)`,
              subLabel: ultraCost ? `${ultraTierMult}× · ${ultraCost}` : `${ultraTierMult}×`,
              srNote: `按 ${ultraTierMult}× 计费`,
              title: `Ultrafast（超快，按 ${ultraTierMult}× 计费）`,
              dataAttrs: {
                'data-gpt-ultrafast': 'true',
                'data-service-tier': 'ultrafast',
              },
            })
          }
          return items
        })()
      : []

  const cursorContextOptions: SteppedLevelOption<CursorContextTier>[] =
    showCursorContextTier && onSelectContextTier
      ? [
          {
            value: '300k',
            label: '300k',
            summaryLabel: '300k',
            subLabel: '默认',
            dataAttrs: { 'data-cursor-context': '300k' },
          },
          {
            value: '1m',
            label: '1M',
            summaryLabel: '1M',
            subLabel: '长上下文',
            title: '1M（更少压缩，单轮消耗更高）',
            dataAttrs: { 'data-cursor-context': '1m' },
          },
        ]
      : []

  const contextTierOptions: SteppedLevelOption<'standard' | '1m'>[] =
    showContextTier && selectedContext
      ? [
          {
            value: 'standard',
            label: '标准',
            summaryLabel: '标准',
            disabled: !contextFamilyHasStandard(contextMembers, selectedContext),
            dataAttrs: { 'data-context': 'standard' },
          },
          {
            value: '1m',
            label: '1M',
            summaryLabel: '1M',
            subLabel: '1.5×',
            srNote: '1.5 倍基础单价',
            title: '1M（1.5 倍基础单价）',
            disabled: !contextFamilyHasLong(contextMembers, selectedContext),
            dataAttrs: { 'data-context': '1m' },
          },
        ]
      : []

  const cursorEffortOptions: SteppedLevelOption<PlatformReasoningEffort>[] =
    showCursorEffort && selectedCursor
      ? EFFORT_OPTIONS.filter((o) => cursorEfforts.includes(o.value)).map((o) => ({
          value: o.value,
          label: o.label,
          summaryLabel: o.label,
          dataAttrs: { 'data-effort': o.value },
        }))
      : []

  const platformEffortOptions: SteppedLevelOption<'follow' | PreferenceEffort>[] =
    showPlatformEffort && effortSupported && onSelectEffort
      ? [
          {
            value: 'follow',
            label: '默认',
            summaryLabel: '跟随模型默认',
            dataAttrs: { 'data-effort': 'follow' },
          },
          ...EFFORT_OPTIONS.filter((o) => effortSupported.includes(o.value)).map((o) => ({
            value: o.value,
            label: o.label,
            summaryLabel: o.label,
            dataAttrs: { 'data-effort': o.value },
          })),
        ]
      : []

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {layout === 'column' && (
        <div
          data-testid="model-picker-extras-summary"
          className="shrink-0 border-b border-border/70 px-3.5 py-3"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-caption font-semibold uppercase tracking-wider text-faint">
              执行参数
            </span>
            {activeCostLabel && (
              <span
                data-testid="model-picker-active-cost"
                className="oc-badge-craft rounded-full bg-accent-soft px-2 py-0.5 text-caption font-semibold tabular-nums text-accent"
              >
                {activeCostLabel}
              </span>
            )}
          </div>
          <div className="mt-2 flex items-center gap-2.5" title={label}>
            <span
              aria-hidden
              className="oc-icon-badge oc-icon-badge-accent oc-breathe-aura size-8 rounded-sm"
            >
              <ModelFamilyIcon family={selectedFamily} size={16} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-meta font-semibold text-fg">
                <span className="truncate">{summaryDisplay.cleanName}</span>
                {summaryDisplay.tags.map((tag) => (
                  <span
                    key={tag.label}
                    aria-hidden="true"
                    className={cn(
                      'inline-flex shrink-0 items-center rounded-full px-1.5 py-px text-micro font-medium leading-tight',
                      tag.tone === 'info' && 'model-picker-tag-info',
                      tag.tone === 'accent' && 'model-picker-tag-accent',
                      tag.tone === 'neutral' && 'model-picker-tag-neutral',
                    )}
                  >
                    {tag.label}
                  </span>
                ))}
                {(swarmMode || (collabMode === 'swarm' && swarmSupported)) && (
                  <span
                    data-testid="model-picker-extras-swarm-tag"
                    className="model-picker-tag-accent inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-px text-micro font-medium leading-tight"
                  >
                    <SolarIcon name="swarm" size={11} tone="inherit" />
                    <span>蜂群</span>
                  </span>
                )}
                {collabMode === 'team' && (
                  <span
                    data-testid="model-picker-extras-collab-tag"
                    className="model-picker-tag-accent inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-px text-micro font-medium leading-tight"
                  >
                    <SolarIcon name="team" size={11} tone="inherit" />
                    <span>团队</span>
                  </span>
                )}
                {collabMode === 'advisor' && (
                  <span
                    data-testid="model-picker-extras-collab-tag"
                    className="model-picker-tag-info inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-px text-micro font-medium leading-tight"
                  >
                    <SolarIcon name="advisor" size={11} tone="inherit" />
                    <span>顾问</span>
                  </span>
                )}
              </div>
              {tierLabel && (
                <p className="mt-0.5 truncate text-caption text-muted">{tierLabel}</p>
              )}
            </div>
          </div>
        </div>
      )}

      <div
        className={cn(
          layout === 'column'
            ? 'min-h-0 flex-1 space-y-4 overflow-y-auto overscroll-contain p-3.5'
            : compact
              ? 'space-y-3'
              : 'space-y-4',
        )}
      >
        {showCursorEffort && selectedCursor && cursorEffortOptions.length > 0 && (
          <div>
            <SectionHeading
              title="思考档位"
              summary={
                effortPreview ??
                EFFORT_OPTIONS.find((o) => o.value === selectedCursor.effort)?.label ??
                selectedCursor.effort ??
                '—'
              }
              summaryAccent={Boolean(effortPreview || selectedCursor.effort)}
              compact={compact}
            />
            <SteppedLevelSlider
              ariaLabel="思考档位"
              compact={compact}
              options={cursorEffortOptions}
              value={selectedCursor.effort ?? cursorEffortOptions[0]!.value}
              onPreviewChange={(opt) => setEffortPreview(opt?.summaryLabel ?? null)}
              onChange={(next) =>
                onSelectCursor(selectedCursor.family, cursorMembers, { effort: next })
              }
              testId="model-picker-effort-slider"
            />
          </div>
        )}

        {showPlatformEffort && effortSupported && onSelectEffort && (
          <div>
            <SectionHeading
              title="思考档位"
              summary={
                effortPreview ??
                (effortActive == null
                  ? '跟随模型默认'
                  : (EFFORT_OPTIONS.find((o) => o.value === effortActive)?.label ?? effortActive))
              }
              summaryAccent={
                effortPreview ? effortPreview !== '跟随模型默认' : effortActive != null
              }
              compact={compact}
            />
            {!compact && (
              <p className="px-1 pb-2 text-caption text-muted">
                较低档偏重响应速度，较高档偏重复杂任务。
              </p>
            )}
            <SteppedLevelSlider
              ariaLabel="思考档位"
              compact={compact}
              options={platformEffortOptions}
              value={effortActive ?? 'follow'}
              onPreviewChange={(opt) => setEffortPreview(opt?.summaryLabel ?? null)}
              onChange={(next) => {
                onSelectEffort(next === 'follow' ? null : next)
                onOpenChange(false)
              }}
              testId="model-picker-effort-slider"
            />
          </div>
        )}

        {showCursorFast && selectedCursor && (
          <div>
            <SectionHeading
              title="速度"
              icon={speedIcon}
              summary={speedDisplay}
              summaryAccent={speedDisplayAccent}
              compact={compact}
            />
            <SteppedLevelSlider
              ariaLabel="速度档位"
              compact={compact}
              options={cursorFastOptions}
              value={selectedCursor.fast ? 'fast' : 'standard'}
              onPreviewChange={(opt) => setSpeedPreview(opt?.summaryLabel ?? null)}
              onChange={(next) =>
                onSelectCursor(selectedCursor.family, cursorMembers, { fast: next === 'fast' })
              }
              testId="model-picker-speed-slider"
            />
          </div>
        )}

        {showGrokFast && (
          <div>
            <SectionHeading
              title="速度"
              icon={speedIcon}
              summary={speedDisplay}
              summaryAccent={speedDisplayAccent}
              compact={compact}
            />
            <SteppedLevelSlider
              ariaLabel="速度档位"
              compact={compact}
              options={grokFastOptions}
              value={grokBuildFastSelected(selectedId) ? 'fast' : 'standard'}
              onPreviewChange={(opt) => setSpeedPreview(opt?.summaryLabel ?? null)}
              onChange={(next) =>
                onRememberAndSelect(next === 'fast' ? GROK_BUILD_FAST_MODEL_ID : GROK_BUILD_MODEL_ID)
              }
              testId="model-picker-speed-slider"
            />
          </div>
        )}

        {showServiceTiers && onSelectServiceTier && (
          <div>
            <SectionHeading
              title="速度"
              icon={speedIcon}
              summary={speedDisplay}
              summaryAccent={speedDisplayAccent}
              compact={compact}
            />
            <SteppedLevelSlider
              ariaLabel="速度档位"
              compact={compact}
              options={serviceTierOptions}
              value={effectiveServiceTier ?? 'standard'}
              onPreviewChange={(opt) => setSpeedPreview(opt?.summaryLabel ?? null)}
              onChange={(next) => {
                onSelectServiceTier(next === 'standard' ? null : next)
                onOpenChange(false)
              }}
              testId="model-picker-speed-slider"
            />
          </div>
        )}

        {showCursorContextTier && onSelectContextTier && (
          <div>
            <SectionHeading
              title="上下文"
              summary={contextPreview ?? (activeCursorContextTier === '1m' ? '1M' : '300k')}
              summaryAccent={
                contextPreview ? contextPreview === '1M' : activeCursorContextTier === '1m'
              }
              compact={compact}
            />
            <SteppedLevelSlider
              ariaLabel="上下文长度"
              compact={compact}
              options={cursorContextOptions}
              value={activeCursorContextTier}
              onPreviewChange={(opt) => setContextPreview(opt?.summaryLabel ?? null)}
              onChange={(next) => {
                onSelectContextTier(next)
                onOpenChange(false)
              }}
              testId="model-picker-context-slider"
            />
          </div>
        )}

        {showContextTier && selectedContext && (
          <div>
            <SectionHeading
              title="上下文"
              summary={
                contextPreview ?? (selectedId === selectedContext.longId ? '1M' : '标准')
              }
              summaryAccent={
                contextPreview
                  ? contextPreview === '1M'
                  : selectedId === selectedContext.longId
              }
              compact={compact}
            />
            <SteppedLevelSlider
              ariaLabel="上下文长度"
              compact={compact}
              options={contextTierOptions}
              value={selectedId === selectedContext.longId ? '1m' : 'standard'}
              onPreviewChange={(opt) => setContextPreview(opt?.summaryLabel ?? null)}
              onChange={(next) => {
                void onSelectContext(selectedContext, contextMembers, {
                  longContext: next === '1m',
                })
              }}
              testId="model-picker-context-slider"
            />
          </div>
        )}

        <CollaborationExtrasSection
          compact={compact}
          showCollabMode={showCollabMode}
          collabMode={collabMode}
          advisorModels={advisorModels}
          advisorModel={advisorModel}
          advisorUnavailableReason={advisorUnavailableReason}
          advisorConsultParents={advisorConsultParents}
          advisorConsultParentReason={advisorConsultParentReason}
          advisorConsultAllowed={advisorConsultAllowed}
          parentEngine={parentEngine}
          collabAsDefault={collabAsDefault}
          collabSaveError={collabSaveError}
          swarmSupported={swarmSupported}
          showSwarmMode={showSwarmMode}
          swarmMode={swarmMode}
          swarmRunning={swarmRunning}
          onSelectCollabMode={onSelectCollabMode}
          onSelectAdvisorModel={onSelectAdvisorModel}
          onCollabAsDefaultChange={onCollabAsDefaultChange}
          onSelectSwarmMode={onSelectSwarmMode}
        />
      </div>
    </div>
  )
}
