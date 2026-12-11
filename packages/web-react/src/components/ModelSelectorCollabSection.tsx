import { DEFAULT_CODEX_ENGINE_MODEL_DISPLAY_NAME } from '@openclaude/protocol/engineModels'
import { Info } from 'lucide-react'
import { type ReactNode, useId, useState } from 'react'
import {
  ADVISOR_ENABLED_HINT,
  ADVISOR_PARENT_BLOCK_REASON,
  ADVISOR_UNAVAILABLE_REASON,
  ALLOWED_ADVISOR_MODEL_IDS,
  SWARM_UNSUPPORTED_REASON,
  advisorParentCapabilityAllowed,
  filterAllowedAdvisorModels,
  type AdvisorModelOption,
  type CollabMode,
} from '../lib/collaborationConfig'
import { parseModelDisplayMeta } from '../lib/modelDisplayMeta'
import { PRODUCT_CAPABILITIES } from '../lib/productCapabilities'
import { cn } from '../lib/utils'
import { Checkbox, Tooltip } from './ui'
import { ModelFamilyIcon, type ModelFamilyKind, detectModelFamily } from './ui/ModelFamilyIcons'
import { Select, type SelectOption } from './ui/Select'
import { SolarIcon } from './ui/SolarIcons'
import { SteppedLevelSlider, type SteppedLevelOption } from './ui/SteppedLevelSlider'

export const TEAM_MODE_SUMMARY = '去中心化跨家族圆桌讨论，盲投交锋并由独立裁判模型收敛决议。'
export const TEAM_MODE_DETAIL =
  '开启后集结多位跨家族模型或已安装专家展开去中心化圆桌讨论：首轮独立盲投、多轮交锋辩论，并由独立裁判模型沉淀共识与分歧，结案后可一键转蜂群或单兵执行。各席位按实际调用模型计费。'
const ADVISOR_MODE_SUMMARY = '顾问只出主意不改文件，主模型验证后交付，按实际顾问型号计费。'
const ADVISOR_MODE_DETAIL =
  '顾问只出主意，不能改文件、跑命令或再派人。主模型必须用证据验证建议后再交付。用户说不要改文件时，这一轮主模型也不会写。此时只用只读工具验证并在回复中交付。咨询按实际顾问型号计费，不承诺更省。'

const COLLAB_MODE_LABELS: Record<CollabMode, string> = {
  solo: '单人',
  advisor: '顾问',
  team: '圆桌',
  swarm: '蜂群',
}

type AdvisorModelPreset = {
  label: string
  description: string
  family: ModelFamilyKind
}

const [ASTRA_ADVISOR_ID, NEON_ADVISOR_ID, CARBON_ADVISOR_ID] = ALLOWED_ADVISOR_MODEL_IDS

const ADVISOR_MODEL_PRESETS: Record<string, AdvisorModelPreset> = {
  [ASTRA_ADVISOR_ID]: {
    label: DEFAULT_CODEX_ENGINE_MODEL_DISPLAY_NAME,
    description: '深度审校 · 严苛排错',
    family: 'gpt',
  },
  [NEON_ADVISOR_ID]: {
    label: 'Gemini 4 Neon',
    description: '综合主力 · 均衡建议',
    family: 'gemini',
  },
  [CARBON_ADVISOR_ID]: {
    label: 'Gemini 4 Carbon',
    description: '重架构方案 · 高阶推理',
    family: 'gemini',
  },
}

function buildAdvisorSelectOption(row: AdvisorModelOption): SelectOption {
  const preset = ADVISOR_MODEL_PRESETS[row.id]
  const family = preset?.family ?? detectModelFamily(`${row.id} ${row.label}`)
  const label = preset?.label ?? parseModelDisplayMeta(row.label, row.id, family).cleanName

  return {
    value: row.id,
    label,
    description: preset?.description,
    icon: (
      <span className="inline-flex size-6 items-center justify-center rounded-md bg-fg/[0.045] text-fg/85 dark:bg-fg/[0.08]">
        <ModelFamilyIcon family={family} size={15} />
      </span>
    ),
  }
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

export function SectionHeading({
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

export function CollaborationExtrasSection({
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
    const visibleAdvisorModels = filterAllowedAdvisorModels(advisorModels)
    const advisorOptions = visibleAdvisorModels.map(buildAdvisorSelectOption)
    const advisorBlocked = !advisorParentCapabilityAllowed({
      parentEngine,
      advisorConsultParents,
      advisorConsultAllowed,
    })
    const advisorBlockReason = advisorConsultParentReason || ADVISOR_PARENT_BLOCK_REASON
    const advisorDisabled = advisorBlocked || visibleAdvisorModels.length === 0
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

    const showInlineAdvisorDisabled =
      advisorDisabled && !(mode === 'advisor' && !advisorBlocked && visibleAdvisorModels.length === 0)
    const showInlineSwarmDisabled = swarmDisabled && mode !== 'swarm'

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
            <span className="truncate">圆桌</span>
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

        {showInlineAdvisorDisabled && (
          <p
            data-testid="model-picker-advisor-disabled-hint"
            className="px-1 text-caption leading-snug text-muted"
          >
            顾问不可用：{advisorDisabledReason}
          </p>
        )}

        {showInlineSwarmDisabled && (
          <p
            data-testid="model-picker-swarm-disabled-hint"
            className="px-1 text-caption leading-snug text-muted"
          >
            {SWARM_UNSUPPORTED_REASON}
          </p>
        )}

        {mode === 'solo' && !compact && (
          <p className="px-1 text-caption leading-snug text-muted">
            主模型独立完成。
          </p>
        )}

        {mode === 'advisor' && (
          <div className="space-y-1.5" data-testid="model-picker-advisor-panel">
            {visibleAdvisorModels.length > 0 ? (
              <div className="space-y-1 px-1">
                <label
                  htmlFor={advisorSelectId}
                  className="block text-caption font-medium leading-snug text-muted"
                >
                  顾问型号
                </label>
                {advisorModel && !visibleAdvisorModels.some((row) => row.id === advisorModel) ? (
                  <span className="block text-caption leading-snug text-warning">
                    已配置的顾问 {advisorModel} 当前不可用，请重新选择。不会自动改成别的型号。
                  </span>
                ) : null}
                <Select
                  id={advisorSelectId}
                  inputSize="sm"
                  align="end"
                  contentClassName="w-[min(19.5rem,calc(100vw-2rem))]"
                  value={
                    advisorModel && visibleAdvisorModels.some((row) => row.id === advisorModel)
                      ? advisorModel
                      : ''
                  }
                  placeholder={
                    advisorModel && !visibleAdvisorModels.some((row) => row.id === advisorModel)
                      ? '请重新选择顾问型号'
                      : '选择顾问型号'
                  }
                  onValueChange={(id) => {
                    if (id) onSelectAdvisorModel?.(id)
                  }}
                  options={advisorOptions}
                  renderValue={(opt) => {
                    if (!opt) {
                      return (
                        <span className="min-w-0 flex-1 truncate text-fg/45">
                          {advisorModel && !visibleAdvisorModels.some((row) => row.id === advisorModel)
                            ? '请重新选择顾问型号'
                            : '选择顾问型号'}
                        </span>
                      )
                    }
                    const preset = ADVISOR_MODEL_PRESETS[opt.value]
                    const family = preset?.family ?? detectModelFamily(`${opt.value} ${opt.label}`)
                    return (
                      <span className="flex min-w-0 flex-1 items-center gap-2">
                        <ModelFamilyIcon family={family} size={15} className="shrink-0 text-fg/85" />
                        <span className="min-w-0 flex-1 truncate font-medium text-fg">
                          {opt.label}
                        </span>
                      </span>
                    )
                  }}
                  data-product-control
                  aria-label="选择顾问型号"
                />
              </div>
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
            detailLabel="查看圆桌模式详细说明"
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
