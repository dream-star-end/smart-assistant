import { DEFAULT_CODEX_ENGINE_MODEL_DISPLAY_NAME } from '@openclaude/protocol/engineModels'
import { CircleAlert, Info } from 'lucide-react'
import { useContext, type ReactNode, useEffect, useId, useState } from 'react'
import {
  ADVISOR_UNAVAILABLE_REASON,
  ALLOWED_ADVISOR_MODEL_IDS,
  type AdvisorModelOption,
} from '../lib/collaborationConfig'
import { SwarmFamilyContext } from '../hooks/useSwarmUi'
import { parseModelDisplayMeta } from '../lib/modelDisplayMeta'
import { cn } from '../lib/utils'
import { Tooltip } from './ui'
import { Switch } from './ui/Switch'
import { ModelFamilyIcon, type ModelFamilyKind, detectModelFamily } from './ui/ModelFamilyIcons'
import { Select, type SelectOption } from './ui/Select'
import { SolarIcon } from './ui/SolarIcons'
import { SteppedLevelSlider, type SteppedLevelOption } from './ui/SteppedLevelSlider'

export const SOLO_MODE_TITLE = '主模型独立完成'
export const SOLO_MODE_COST = '约 1× 计费'
export const SOLO_MODE_SUMMARY = '适合日常问答、文档写作与单线代码修改，响应最快，仅按当前主模型单次计费。'

export const TEAM_MODE_TITLE = '多模型圆桌辩论出方案'
export const TEAM_MODE_COST = '约 2~4× 计费'
export const TEAM_MODE_SUMMARY = '适合决策评审、方案对比与深度研究：多方独立提出观点并交叉辩论，综合形成决议，各席位按实际调用计费。'
export const TEAM_MODE_DETAIL =
  '开启后由多位模型或已安装专家展开圆桌讨论：先独立提出观点，再多模型交叉核验与辩论，最终提炼共识与分歧，结案后可一键转交执行。各席位按实际调用模型计费。'

export const ADVISOR_MODE_TITLE = '主模型执行 + 关键节点请教顾问'
export const ADVISOR_MODE_COST = '约 1.2~2× 计费'
export const ADVISOR_MODE_SUMMARY = '顾问只出主意不改文件，主模型验证后交付，按实际顾问型号额外计费。'
export const ADVISOR_MODE_DETAIL =
  '顾问只出主意，不能改文件、跑命令或再派人。主模型必须用证据验证建议后再交付。用户说不要改文件时，这一轮主模型也不会写。此时只用只读工具验证并在回复中交付。咨询按实际顾问型号计费，不承诺更省。'

export const SWARM_MODE_TITLE = '多助手拆解分工并行干活'
export const SWARM_MODE_COST = '按各成员累加计费'
export const SWARM_MODE_SUMMARY = '多位助手拆解任务并行处理，由主模型统筹汇总（区别于圆桌辩论，适合大型任务分工执行）。'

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

export function CollabModeHint({
  title,
  costHint,
  summary,
  detail,
  detailLabel,
  testId,
}: {
  title?: string
  costHint?: string
  summary: string
  detail?: string
  detailLabel?: string
  testId?: string
}) {
  return (
    <div
      data-testid={testId}
      className="rounded-xl border border-border/60 bg-bg/50 px-2.5 py-2 text-caption leading-snug text-muted"
    >
      {(title || costHint) && (
        <div className="mb-0.5 flex flex-wrap items-center justify-between gap-1.5">
          {title && <span className="font-medium text-fg/90">{title}</span>}
          {costHint && (
            <span className="rounded-full bg-hover px-1.5 py-px text-micro font-medium text-muted">
              {costHint}
            </span>
          )}
        </div>
      )}
      <div className="flex items-start gap-1.5">
        <span className="min-w-0 flex-1">{summary}</span>
        {detail && detailLabel && (
          <Tooltip content={detail} side="top">
            <button
              type="button"
              aria-label={detailLabel}
              className="inline-flex size-4 shrink-0 items-center justify-center rounded text-faint outline-none transition-colors hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-8"
            >
              <Info size={13} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </Tooltip>
        )}
      </div>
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

export function AdvisorModelPickerBlock({
  advisorModel,
  visibleAdvisorModels,
  advisorUnavailableReason,
  onSelectAdvisorModel,
}: {
  advisorModel?: string | null
  visibleAdvisorModels: readonly AdvisorModelOption[]
  advisorUnavailableReason?: string
  onSelectAdvisorModel?: (id: string) => void
}) {
  const advisorSelectId = useId()
  const advisorOptions = visibleAdvisorModels.map(buildAdvisorSelectOption)
  return (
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
        title={ADVISOR_MODE_TITLE}
        costHint={ADVISOR_MODE_COST}
        summary={ADVISOR_MODE_SUMMARY}
        detail={ADVISOR_MODE_DETAIL}
        detailLabel="查看顾问模式详细说明"
      />
    </div>
  )
}

export function SwarmOptions() {
  return (
    <div className="space-y-2.5">
      <div
        data-testid="model-picker-swarm-tiering-hint"
        className="rounded-xl border border-border/60 bg-bg/50 px-2.5 py-2 text-caption leading-snug text-muted"
      >
        <div className="mb-0.5 flex flex-wrap items-center justify-between gap-1.5">
          <span className="font-medium text-fg/90">{SWARM_MODE_TITLE}</span>
          <span className="rounded-full bg-hover px-1.5 py-px text-micro font-medium text-muted">
            {SWARM_MODE_COST}
          </span>
        </div>
        <p>{SWARM_MODE_SUMMARY}</p>
      </div>
      <div className="px-1">
        <SwarmFamilySetting />
      </div>
    </div>
  )
}

function SwarmFamilySetting() {
  const policy = useContext(SwarmFamilyContext)
  const [showCost, setShowCost] = useState(false)
  const hintId = useId()
  const descriptionId = useId()
  useEffect(() => {
    if (!showCost) return
    // Radix dismisses the picker at document capture, before the button's key handler.
    const closeHint = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setShowCost(false)
    }
    window.addEventListener('keydown', closeHint, true)
    return () => window.removeEventListener('keydown', closeHint, true)
  }, [showCost])
  if (!policy) return null
  return (
    <div className="grid grid-cols-[1fr_auto] items-center gap-x-1 border-t border-border pt-2">
      <div className="flex items-center text-body font-semibold text-fg">
        多模型深度协作
        <span className="relative inline-flex shrink-0">
          <button
            type="button"
            aria-label="多模型深度协作费用说明"
            aria-describedby={showCost ? hintId : undefined}
            aria-expanded={showCost}
            className="inline-flex size-7 items-center justify-center rounded-full text-muted hover:text-accent focus-visible:ring-2 focus-visible:ring-ring aria-expanded:text-accent [@media(hover:none)]:size-11"
            onPointerEnter={(event) => { if (event.pointerType === 'mouse') setShowCost(true) }}
            onPointerLeave={(event) => { if (event.pointerType === 'mouse') setShowCost(false) }}
            onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) setShowCost(true) }}
            onBlur={() => setShowCost(false)}
            onClick={(event) => { event.currentTarget.focus(); setShowCost(true) }}
          >
            <CircleAlert size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
          {showCost && (
            <span id={hintId} role="tooltip" className="oc-tooltip-card pointer-events-none absolute bottom-full left-1/2 z-[var(--z-tooltip)] mb-1 w-max max-w-[min(13rem,70vw)] -translate-x-1/2 rounded-md px-2.5 py-1.5 text-meta font-medium leading-snug after:absolute after:left-1/2 after:top-full after:size-2 after:-translate-x-1/2 after:-translate-y-1/2 after:rotate-45 after:bg-inherit">
              启用多模型深度协作可能会产生更高费用
            </span>
          )}
        </span>
      </div>
      <Switch
        aria-label="多模型深度协作"
        aria-describedby={descriptionId}
        data-product-control
        checked={policy.allowed}
        onCheckedChange={policy.setAllowed}
      />
      <p id={descriptionId} className="col-span-2 text-caption leading-snug text-muted">
        {policy.allowed ? '允许联合不同系列模型协同处理，费用可能更高。' : '仅使用当前系列模型协同处理。'}新对话会记住上次选择。
      </p>
    </div>
  )
}

export function LegacySwarmExtrasSection({
  compact,
  swarmMode,
  swarmRunning,
  onSelectSwarmMode,
}: {
  compact: boolean
  swarmMode: boolean
  swarmRunning: boolean
  onSelectSwarmMode: (enabled: boolean) => void
}) {
  const [previewLabel, setPreviewLabel] = useState<string | null>(null)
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
      {!compact && !swarmMode && (
        <p data-testid="model-picker-swarm-tiering-hint" className="px-1 pb-2 text-caption leading-relaxed text-muted">
          多助手并行拆解与协作讨论；主控深度统筹，辅助任务自动选用轻量快模省配额，按各成员档位实扣。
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
      {swarmMode && <div className="mt-2"><SwarmOptions /></div>}
      {swarmRunning && (
        <p data-testid="model-picker-swarm-running-hint" className="mt-1.5 px-1 text-caption leading-relaxed text-muted">
          当前蜂群运行中；切回单人将在下一条消息生效，不影响看板查看。
        </p>
      )}
    </div>
  )
}
