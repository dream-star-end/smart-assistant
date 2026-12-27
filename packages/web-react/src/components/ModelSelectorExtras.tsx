import type {
  ContextTierFamily,
  CursorContextTier,
  CursorEngineFamilyId,
  PlatformReasoningEffort,
  ServiceTier,
} from '@openclaude/protocol/browser'
import { ChevronDown, MessageSquareMore, UserRound, Zap } from 'lucide-react'
import { useState } from 'react'
import { useDeveloperMode } from '../lib/developerMode'
import {
  ADVISOR_ENABLED_HINT,
  ADVISOR_PARENT_BLOCK_REASON,
  ADVISOR_UNAVAILABLE_REASON,
  SWARM_UNSUPPORTED_REASON,
  advisorParentCapabilityAllowed,
  filterAllowedAdvisorModels,
  type AdvisorModelOption,
  type CollabMode,
} from '../lib/collaborationConfig'
import {
  GROK_BUILD_FAST_MODEL_ID,
  GROK_BUILD_MODEL_ID,
  type ContextPickerTier,
  contextPickerTier,
  contextFamilyHasLong,
  contextFamilyHasStandard,
  cursorFamilyHasFast,
  cursorFamilyHasStandard,
  cursorPickerDef,
  grokBuildFastSelected,
  isModelDegraded,
  modelCostLabel,
} from '../lib/cursorModelPicker'
import { EFFORT_OPTIONS, SESSION_EFFORT_OPTIONS } from '../lib/effortOptions'
import {
  parseModelDisplayMeta,
  type ModelDisplayTag,
  type ParsedModelDisplay,
} from '../lib/modelDisplayMeta'
import { usePersistentControl } from './composer/persistentTurn'
import { PersistentTurnControl } from './composer/PersistentTurnControl'
import type { SessionEffort } from '../lib/modelPreferences'
import { PRODUCT_CAPABILITIES } from '../lib/productCapabilities'
import type { PublicModel } from '../lib/types'
import { cn } from '../lib/utils'
import {
  AdvisorModelPickerBlock,
  CollabModeHint,
  LegacySwarmExtrasSection,
  SwarmOptions,
  SectionHeading,
  TEAM_MODE_DETAIL,
  TEAM_MODE_SUMMARY,
} from './ModelSelectorCollabSection'
import { ModelPickerDoneBar } from './ModelSelectorSearch'
import { Checkbox } from './ui'
import { ModelFamilyIcon, type ModelFamilyKind, detectModelFamily } from './ui/ModelFamilyIcons'
import { SolarIcon } from './ui/SolarIcons'
import { SteppedLevelSlider, type SteppedLevelOption } from './ui/SteppedLevelSlider'

export type ExtrasLayout = 'dock' | 'column' | 'tab'

export { parseModelDisplayMeta, type ModelDisplayTag, type ParsedModelDisplay }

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
  effortActive?: SessionEffort | null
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
    next?: ContextPickerTier,
  ) => Promise<void>
  onSelectEffort?: (value: SessionEffort | null) => void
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
  const persistent = usePersistentControl()
  const [effortPreview, setEffortPreview] = useState<string | null>(null)
  const [developerMode] = useDeveloperMode()
  const [advancedManualOpen, setAdvancedManualOpen] = useState<boolean | null>(null)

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
          return items.filter(({ value }) => value === 'standard' || availableServiceTiers.includes(value))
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

  const contextValue = selectedContext ? contextPickerTier(selectedContext, selectedId) : 'standard'
  const availableContextMembers = contextMembers.filter((m) => !isModelDegraded(m))
  const middle = selectedContext && 'middleId' in selectedContext
    ? contextMembers.find((m) => m.id === selectedContext.middleId)
    : undefined
  const contextTierOptions: SteppedLevelOption<ContextPickerTier>[] =
    showContextTier && selectedContext
      ? [
          {
            value: 'standard',
            label: '标准',
            summaryLabel: '标准',
            disabled: !contextFamilyHasStandard(availableContextMembers, selectedContext),
            dataAttrs: { 'data-context': 'standard' },
          },
          ...(middle ? [{
            value: '400k' as const,
            label: '400K',
            summaryLabel: '400K',
            subLabel: '标准价',
            title: '400K（与标准档单价相同，更长的上下文可能消耗更多额度）',
            disabled: isModelDegraded(middle),
            dataAttrs: { 'data-context': '400k' },
          }] : []),
          {
            value: '1m',
            label: '1M',
            summaryLabel: '1M',
            subLabel: '1.5×',
            srNote: '1.5 倍基础单价',
            title: '1M（1.5 倍基础单价）',
            disabled: !contextFamilyHasLong(availableContextMembers, selectedContext),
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

  const platformEffortOptions: SteppedLevelOption<'follow' | SessionEffort>[] =
    showPlatformEffort && effortSupported && onSelectEffort
      ? [
          {
            value: 'follow',
            label: '默认',
            summaryLabel: '跟随模型默认',
            dataAttrs: { 'data-effort': 'follow' },
          },
          ...SESSION_EFFORT_OPTIONS.filter((o) => effortSupported.includes(o.value)).map((o) => ({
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
                    <span>圆桌</span>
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
            ? 'min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain p-3'
            : compact
              ? 'space-y-3'
              : 'space-y-4',
        )}
      >
        {showCursorEffort && selectedCursor && cursorEffortOptions.length > 0 && (
          <div>
            <SectionHeading
              title="思考深度"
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
              ariaLabel="思考深度"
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

        {showPlatformEffort && !persistent?.active && effortSupported && onSelectEffort && (
          <div>
            <SectionHeading
              title="思考深度"
              summary={
                effortPreview ??
                (effortActive == null
                  ? '跟随模型默认'
                  : (SESSION_EFFORT_OPTIONS.find((o) => o.value === effortActive)?.label ?? effortActive))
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
              ariaLabel="思考深度"
              compact={compact}
              options={platformEffortOptions}
              value={effortActive ?? 'follow'}
              onPreviewChange={(opt) => setEffortPreview(opt?.summaryLabel ?? null)}
              onChange={(next) => onSelectEffort(next === 'follow' ? null : next)}
              testId="model-picker-effort-slider"
            />
          </div>
        )}

        {(() => {
          const hasSpeedControl = Boolean(
            (showCursorFast && selectedCursor) ||
              showGrokFast ||
              (showServiceTiers && onSelectServiceTier),
          )
          const hasContextControl = Boolean(
            (showCursorContextTier && onSelectContextTier) ||
              (showContextTier && selectedContext),
          )
          const hasAdvancedControls = Boolean(persistent || hasSpeedControl || hasContextControl)
          if (!hasAdvancedControls) return null
          const hasPrimaryControls = Boolean(
            (showCursorEffort && selectedCursor && cursorEffortOptions.length > 0) ||
              (showPlatformEffort && !persistent?.active && effortSupported && onSelectEffort) ||
              (showCollabMode && onSelectCollabMode) ||
              (showSwarmMode && onSelectSwarmMode),
          )
          const hasNonDefaultAdvanced = Boolean(
            persistent?.active ||
              (showCursorFast && selectedCursor?.fast) ||
              (showGrokFast && grokBuildFastSelected(selectedId)) ||
              (showServiceTiers && Boolean(effectiveServiceTier)) ||
              (showCursorContextTier && activeCursorContextTier === '1m') ||
              (showContextTier && contextValue !== 'standard'),
          )
          const advancedOpen =
            advancedManualOpen ?? (!hasPrimaryControls || hasNonDefaultAdvanced || developerMode)
          const activeBadges: string[] = []
          if (persistent?.active && !persistent.stale) activeBadges.push('持续')
          if (speedDisplayAccent && speedDisplay) activeBadges.push(speedDisplay)
          if (showCursorContextTier && activeCursorContextTier === '1m') activeBadges.push('1M')
          if (showContextTier && contextValue !== 'standard') {
            activeBadges.push(contextValue === '400k' ? '400K' : '1M')
          }
          const advancedBody = (
            <div className={cn(compact ? 'space-y-3' : 'space-y-3.5', hasPrimaryControls && 'pt-2.5')}>
              <PersistentTurnControl />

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
                      contextPreview ?? contextTierOptions.find((opt) => opt.value === contextValue)?.summaryLabel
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
                    value={contextValue}
                    onPreviewChange={(opt) => setContextPreview(opt?.summaryLabel ?? null)}
                    onChange={(next) => {
                      void onSelectContext(selectedContext, contextMembers, next)
                    }}
                    testId="model-picker-context-slider"
                  />
                </div>
              )}
            </div>
          )
          if (!hasPrimaryControls) return advancedBody
          return (
            <details
              data-testid="model-picker-advanced-section"
              open={advancedOpen}
              onToggle={(e) => setAdvancedManualOpen(e.currentTarget.open)}
              className="rounded-xl border border-border/60 bg-bg/50 px-2.5 py-2"
            >
              <summary
                data-testid="model-picker-advanced-toggle"
                className="flex cursor-pointer list-none items-center justify-between gap-2 text-caption font-medium text-muted outline-none hover:text-fg focus-visible:text-fg [&::-webkit-details-marker]:hidden"
              >
                <span>高级参数</span>
                <span className="flex items-center gap-1.5">
                  <span className={cn('text-micro', activeBadges.length > 0 ? 'font-medium text-accent' : 'text-faint')}>
                    {activeBadges.length > 0 ? activeBadges.join(' · ') : '默认'}
                  </span>
                  <ChevronDown
                    size={13}
                    strokeWidth={1.75}
                    aria-hidden="true"
                    className={cn('shrink-0 text-faint transition-transform duration-150', advancedOpen && 'rotate-180')}
                  />
                </span>
              </summary>
              {advancedBody}
            </details>
          )
        })()}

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

      {layout === 'column' && <ModelPickerDoneBar onDone={() => onOpenChange(false)} />}
    </div>
  )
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
  if (showCollabMode && onSelectCollabMode) {
    // ModelSelector passes the saved choice and the capability-checked swarm flag separately.
    // Mirror sendCollabFields without rewriting a preference just because the panel opened.
    const swarmFallbackToSolo = collabMode === 'swarm' && !swarmMode
    const mode: CollabMode = swarmFallbackToSolo ? 'solo' : collabMode ?? 'solo'
    const visibleAdvisorModels = filterAllowedAdvisorModels(advisorModels)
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
    const segBtnClass = (active: boolean, fallback = false) =>
      cn(
        'oc-btn-tactile oc-spring-press flex min-h-12 min-w-0 flex-col items-center justify-center gap-1 rounded-lg py-1.5 text-meta leading-tight transition-colors focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-45',
        active
          ? 'oc-segmented-thumb font-semibold text-accent outline outline-1 -outline-offset-1 outline-accent/25'
          : fallback
            ? 'border border-dashed border-border-strong/90 bg-bg/70 font-medium text-fg/85 outline-none enabled:hover:border-accent/50 enabled:hover:text-fg'
            : 'font-medium text-muted outline-none enabled:hover:text-fg',
      )
    const showInlineAdvisorDisabled =
      advisorDisabled && !(mode === 'advisor' && !advisorBlocked && visibleAdvisorModels.length === 0)
    const showInlineSwarmDisabled = swarmDisabled && !swarmFallbackToSolo

    return (
      <div data-testid="model-picker-collab-section" className="flex flex-col gap-2.5">
        <h3 className="px-1 text-body font-semibold text-fg">协作方式</h3>
        <fieldset
          aria-label="协作方式"
          data-testid="model-picker-collab-segments"
          className="oc-surface-recessed m-0 grid min-w-0 grid-cols-4 gap-0.5 rounded-xl border-0 p-1"
        >
          <button
            type="button"
            aria-pressed={mode === 'solo' && !swarmFallbackToSolo}
            title={
              swarmFallbackToSolo
                ? '当前默认是蜂群，本模型暂按单人发送；点击保存为单人模式'
                : '主模型独立完成'
            }
            data-collab-mode="solo"
            data-swarm-mode="solo"
            data-fallback-solo={swarmFallbackToSolo ? 'true' : undefined}
            onClick={() => onSelectCollabMode('solo')}
            className={segBtnClass(mode === 'solo' && !swarmFallbackToSolo, swarmFallbackToSolo)}
          >
            <UserRound size={18} strokeWidth={1.65} aria-hidden="true" />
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
            <MessageSquareMore size={18} strokeWidth={1.65} aria-hidden="true" />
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
            <SolarIcon name="team" size={18} tone="inherit" />
            <span className="truncate">圆桌</span>
          </button>
          <button
            type="button"
            aria-pressed={mode === 'swarm'}
            disabled={swarmDisabled}
            title={swarmDisabled ? SWARM_UNSUPPORTED_REASON : '多位智能体并行处理，按各成员实际调用计费。'}
            data-collab-mode="swarm"
            data-swarm-mode="swarm"
            onClick={() => {
              if (swarmDisabled) return
              onSelectCollabMode('swarm')
            }}
            className={segBtnClass(mode === 'swarm')}
          >
            <SolarIcon name="swarm" size={18} tone="inherit" />
            <span className="truncate">蜂群</span>
          </button>
        </fieldset>

        {swarmFallbackToSolo && (
          <output
            data-testid="model-picker-swarm-unsupported-hint"
            className="block rounded-xl border border-border/75 bg-bg/65 px-2.5 py-2 text-caption leading-snug text-muted"
          >
            <span className="block font-medium text-fg/85">当前为默认蜂群（本模型暂按单人发送）</span>
            <span className="mt-0.5 block">
              点上方「单人」可将当前对话保存为单人，或直接勾选下方把新对话默认改为单人。
            </span>
          </output>
        )}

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

        {mode === 'solo' && !compact && !swarmFallbackToSolo && (
          <div
            data-testid="model-picker-collab-scenario"
            className="rounded-xl border border-border/60 bg-bg/50 px-2.5 py-2 text-caption leading-relaxed text-muted"
          >
            <p className="font-medium text-fg/85">主模型独立完成</p>
            <p className="mt-0.5 text-muted">
              适合日常问答、文档写作与单线代码修改，响应最快，仅按当前主模型单次计费。
            </p>
          </div>
        )}

        {mode === 'advisor' && (
          <AdvisorModelPickerBlock
            advisorModel={advisorModel}
            visibleAdvisorModels={visibleAdvisorModels}
            advisorUnavailableReason={advisorUnavailableReason}
            onSelectAdvisorModel={onSelectAdvisorModel}
          />
        )}

        {mode === 'team' && (
          <CollabModeHint
            summary={TEAM_MODE_SUMMARY}
            detail={TEAM_MODE_DETAIL}
            detailLabel="查看圆桌模式详细说明"
          />
        )}

        {mode === 'swarm' && <SwarmOptions />}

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
              controlClassName="[&_.oc-checkbox-box:not(:checked)]:border-border-control"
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
    return (
      <LegacySwarmExtrasSection
        compact={compact}
        swarmMode={swarmMode}
        swarmRunning={swarmRunning}
        onSelectSwarmMode={onSelectSwarmMode}
      />
    )
  }
  return null
}
