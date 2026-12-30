import { type CursorContextTier, DEFAULT_CODEX_ENGINE_MODEL, DEFAULT_CODEX_ENGINE_MODEL_DISPLAY_NAME, contextFamilyByModelId, cursorFamilySupportsContextTier } from "@openclaude/protocol/engineModels";
import { type ServiceTier, serviceTierBillingMultiplierNumber } from "@openclaude/protocol/serviceTiers";
import { AlertTriangle, ChevronDown, Loader2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useShortViewport, useViewportClass } from '../hooks/useMdViewport'
import type { AdvisorModelOption, CollabMode } from '../lib/collaborationConfig'
import {
  GROK_BUILD_MODEL_ID,
  contextPickerTier,
  cursorPickerDef,
  grokBuildFastSelected,
  isGrokBuildCatalogId,
  modelCostLabel,
} from '../lib/cursorModelPicker'
import { isDegraded, modelLabel, type LockedSelectInfo } from './modelSelectorMeta'
import { type ExecutionEnv, filterModelsForExecutionEnv } from '../lib/modelExecutionEnv'
import { usePersistentControl } from './composer/persistentTurn'
import { type SessionEffort, sessionServiceTierFor } from '../lib/modelPreferences'
import { PRODUCT_CAPABILITIES } from '../lib/productCapabilities'
import type { LockedPublicModel, PublicModel } from '../lib/types'
import { cn } from '../lib/utils'
import { LazyModelSelectorPanel, preloadModelSelectorPanel } from './lazyModelSelectorPanel'
import { EFFORT_OPTIONS, SESSION_EFFORT_OPTIONS } from '../lib/effortOptions'
import { Badge, DropdownMenu, DropdownMenuTrigger } from './ui'
import { AtelierIcon } from './ui/AtelierIcons'
import { SolarIcon } from './ui/SolarIcons'

export { isDegraded, modelLabel, preloadModelSelectorPanel, type LockedSelectInfo }

/** 手机紧凑模型胶囊去除末尾括号平台/通道后缀（如 ` (Antigravity)`、`（Codex）`），保留核心型号名。 */
export function compactMobileModelLabel(label: string): string {
  const stripped = label.replace(/\s*(?:\([^()]*\)|（[^（）]*）)\s*$/, '').trim()
  return stripped || label
}

function CostMark({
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
    <span className={cn('shrink-0 text-caption font-normal tabular-nums text-faint', className)}>
      {label}
    </span>
  )
}

function promoLabelOf(model: { promo_label?: unknown } | undefined): string | undefined {
  const value = model?.promo_label
  return typeof value === 'string' && value.trim() ? value : undefined
}

function PromoBadge({ label, className }: { label?: string; className?: string }) {
  if (!label) return null
  return <Badge tone="warning" className={className}>{label}</Badge>
}

function lockedPlainLabel(model: LockedPublicModel): string {
  return typeof model.display_name === 'string' && model.display_name.trim()
    ? model.display_name
    : model.id
}

/**
 * 团队模式队长引擎的展示名。引擎 id 权威 = @openclaude/protocol 的
 * DEFAULT_CODEX_ENGINE_MODEL（与 master bridge teamMode 强制覆盖的常量同源，
 * 见 commercial ws/userChatBridge.ts「teamMode.main」分支）；展示名优先取
 * /api/public/models 里同 id 模型的 display_name，列表未含该模型时退回固定标签。
 */
export function resolveTeamLeaderModel(
  models: PublicModel[],
  teamLeaderModelId?: string | null,
  lockedModels: LockedPublicModel[] = [],
): PublicModel | LockedPublicModel | undefined {
  const serverId =
    typeof teamLeaderModelId === 'string' && teamLeaderModelId.trim()
      ? teamLeaderModelId.trim()
      : undefined
  const targetId = serverId ?? DEFAULT_CODEX_ENGINE_MODEL
  return models.find((x) => x.id === targetId) ?? lockedModels.find((x) => x.id === targetId)
}

export function teamEngineLabel(
  models: PublicModel[],
  teamLeaderModelId?: string | null,
  lockedModels: LockedPublicModel[] = [],
): string {
  const serverId =
    typeof teamLeaderModelId === 'string' && teamLeaderModelId.trim()
      ? teamLeaderModelId.trim()
      : undefined
  const targetId = serverId ?? DEFAULT_CODEX_ENGINE_MODEL
  const usable = models.find((x) => x.id === targetId)
  if (usable) return modelLabel(usable)
  const locked = lockedModels.find((x) => x.id === targetId)
  if (locked) return lockedPlainLabel(locked)
  if (serverId && serverId !== DEFAULT_CODEX_ENGINE_MODEL) return serverId
  return DEFAULT_CODEX_ENGINE_MODEL_DISPLAY_NAME
}

function triggerLabel(
  models: PublicModel[],
  selected: PublicModel | undefined,
  loading?: boolean,
  contextTier?: CursorContextTier | null,
): string {
  if (selected) {
    const cursor = cursorPickerDef(selected)
    if (cursor) {
      return contextTier === '1m' && cursorFamilySupportsContextTier(cursor.family)
        ? cursor.familyLabel + ' 1M'
        : cursor.familyLabel
    }
    const context = contextFamilyByModelId(selected.id)
    if (context) {
      const tier = contextPickerTier(context, selected.id)
      return tier === 'standard' ? context.familyLabel : `${context.familyLabel} ${tier.toUpperCase()}`
    }
    if (isGrokBuildCatalogId(selected.id)) {
      const standard = models.find((m) => m.id === GROK_BUILD_MODEL_ID)
      return standard ? modelLabel(standard) : 'Grok 4.7'
    }
    return modelLabel(selected)
  }
  if (loading) return '加载模型…'
  return models.length ? '请选择模型' : '暂无可用模型'
}

type ComposerDynamicPlacement = {
  forceSheet: boolean
  side: 'top' | 'bottom'
}

const DEFAULT_COMPOSER_PLACEMENT: ComposerDynamicPlacement = {
  forceSheet: false,
  side: 'top',
}

function measureComposerPlacement(el: HTMLElement | null): ComposerDynamicPlacement {
  if (!el || typeof window === 'undefined') return DEFAULT_COMPOSER_PLACEMENT
  const rect = el.getBoundingClientRect()
  if (rect.height <= 0 || window.innerHeight <= 0) {
    return DEFAULT_COMPOSER_PLACEMENT
  }
  const vh = window.visualViewport?.height ?? window.innerHeight
  // 留出 16px 顶部视口安全边距 + 顶栏余量，避免空态居中输入框向上弹出撞到 y=0 顶边。
  const spaceAbove = rect.top - 56
  const spaceBelow = vh - rect.bottom - 16
  if (spaceAbove < 380 && spaceBelow < 380) {
    return { forceSheet: true, side: 'top' }
  }
  if (spaceAbove < 460 && spaceBelow > spaceAbove) {
    return { forceSheet: false, side: 'bottom' }
  }
  return DEFAULT_COMPOSER_PLACEMENT
}

function resolveSelectorCatalog(
  models: PublicModel[],
  lockedModels: LockedPublicModel[],
  selectedId: string | undefined,
  executionEnv: ExecutionEnv,
) {
  const isDesktopEnv = executionEnv === 'desktop'
  const effectiveModels = isDesktopEnv ? filterModelsForExecutionEnv(models, 'desktop') : models
  const effectiveLockedModels = isDesktopEnv
    ? filterModelsForExecutionEnv(lockedModels, 'desktop')
    : lockedModels
  const selected = effectiveModels.find((m) => m.id === selectedId)
  return { isDesktopEnv, effectiveModels, effectiveLockedModels, selected }
}

/**
 * 对话模型选择器（Aurora 顶栏）。完全由 GET /api/public/models 的结果驱动，
 * 不持有任何硬编码/demo 模型列表。下拉/Sheet 主体已拆至懒块 ModelSelectorPanel.tsx，
 * 首屏仅承载轻量触发按钮与计费/速度徽标。
 */
export function ModelSelector({
  models,
  lockedModels = [],
  selectedId,
  onSelect,
  onLockedSelect,
  loading,
  teamEngineActive,
  teamLeaderModelId,
  effortSupported,
  effortActive,
  onSelectEffort,
  contextTier,
  onSelectContextTier,
  serviceTier,
  onSelectServiceTier,
  collabMode,
  onSelectCollabMode,
  advisorModels,
  advisorModel,
  advisorUnavailableReason,
  advisorConsultParents,
  advisorConsultParentReason,
  advisorConsultAllowed,
  parentEngine,
  onSelectAdvisorModel,
  collabAsDefault,
  onCollabAsDefaultChange,
  collabSaveError,
  swarmSupported,
  swarmMode,
  swarmRunning,
  onSelectSwarmMode,
  open,
  onOpenChange,
  onCancelSwitch,
  placement = 'header',
  executionEnv = 'cloud',
  onSwitchExecutionEnv,
  switchingExecutionEnv = false,
}: {
  models: PublicModel[]
  lockedModels?: LockedPublicModel[]
  selectedId?: string
  onSelect: (id: string) => void
  onLockedSelect?: (info: LockedSelectInfo) => void
  loading?: boolean
  /** @deprecated OCV5-1053: 团队模式不再锁死模型选择器；保留可选类型避免外部调用方破坏。 */
  teamEngineActive?: boolean
  /** @deprecated OCV5-1053: 团队模式不再强制覆盖为固定队长模型。 */
  teamLeaderModelId?: string
  effortSupported?: readonly string[]
  effortActive?: SessionEffort | null
  onSelectEffort?: (value: SessionEffort | null) => void
  /**
   * Cursor Opus/Fable 上下文档位(300k 默认 / 1M)。
   */
  contextTier?: CursorContextTier | null
  onSelectContextTier?: (tier: CursorContextTier) => void
  /**
   * OCV5-434 / OCV5-798 速度档位（Fast 2× / Ultrafast 6×），默认标准。
   */
  serviceTier?: ServiceTier | null
  onSelectServiceTier?: (tier: ServiceTier | null) => void
  /** OCV5-1053 统一四态协作方式（单人 / 顾问 / 团队 / 蜂群）。 */
  collabMode?: CollabMode
  onSelectCollabMode?: (mode: CollabMode) => void
  advisorModels?: readonly AdvisorModelOption[]
  advisorModel?: string | null
  advisorUnavailableReason?: string
  advisorConsultParents?: readonly string[]
  advisorConsultParentReason?: string
  advisorConsultAllowed?: boolean
  parentEngine?: string | null
  onSelectAdvisorModel?: (id: string) => void
  collabAsDefault?: boolean
  onCollabAsDefaultChange?: (v: boolean) => void
  collabSaveError?: string | null
  /** OCV5-843 Antigravity 蜂群模式：面板内协作模式开关 + 模型胶囊激活态样式。 */
  swarmSupported?: boolean
  swarmMode?: boolean
  swarmRunning?: boolean
  onSelectSwarmMode?: (enabled: boolean) => void
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 压缩切换进行中时给出：trigger 此时禁用，这是放弃等待、保留原模型的唯一入口。 */
  onCancelSwitch?: () => void
  /** 渲染宿主：header = 顶栏向下左对齐；composer = 输入框底栏右侧向上右对齐（OCV5-872）。 */
  placement?: 'header' | 'composer'
  /** 当前执行环境：desktop 严格过滤为仅远程服务池模型；cloud 展示全部模型。 */
  executionEnv?: ExecutionEnv
  /** 在模型面板内快捷切换执行环境（如「切到云端容器」）。 */
  onSwitchExecutionEnv?: (next: ExecutionEnv) => void
  switchingExecutionEnv?: boolean
}) {
  void teamEngineActive
  void teamLeaderModelId
  const { isDesktopEnv, effectiveModels, effectiveLockedModels, selected } =
    resolveSelectorCatalog(models, lockedModels, selectedId, executionEnv)
  const effectiveSelectedId = selected?.id
  const selectedCursor = cursorPickerDef(selected)
  const selectedDegraded = selected ? isDegraded(selected) : false
  const effectiveServiceTier = sessionServiceTierFor(selected, serviceTier, executionEnv)
  const triggerCostMultiplier = serviceTierBillingMultiplierNumber(effectiveSelectedId, effectiveServiceTier)
  const label = triggerLabel(effectiveModels, selected, loading, contextTier)
  const mobileLabel = compactMobileModelLabel(label)
  const hasCompactLabel = mobileLabel !== label
  const fastTierMult = serviceTierBillingMultiplierNumber(effectiveSelectedId, 'fast')
  const ultraTierMult = serviceTierBillingMultiplierNumber(effectiveSelectedId, 'ultrafast')
  const persistent = usePersistentControl()
  const persistentLabel = persistent?.active ? (persistent.stale ? '持续已失效' : '∞ 持续') : null
  const mobileSpeedBadge = (() => {
    if (persistentLabel) return persistentLabel
    if (selectedCursor?.fast) return 'Fast'
    if (grokBuildFastSelected(effectiveSelectedId)) return 'Fast'
    if (effectiveServiceTier === 'ultrafast') return `Ultrafast ${ultraTierMult}×`
    if (effectiveServiceTier === 'fast') return `Fast ${fastTierMult}×`
    return null
  })()
  const effortLabel = (() => {
    if (selectedCursor) {
      return EFFORT_OPTIONS.find((o) => o.value === selectedCursor.effort)?.label ?? null
    }
    if (effortSupported && effortSupported.length > 0 && effortActive) {
      return SESSION_EFFORT_OPTIONS.find((o) => o.value === effortActive)?.label ?? null
    }
    return null
  })()
  const tierLabel = (() => {
    if (persistentLabel) return persistentLabel
    const parts: string[] = []
    if (selectedCursor) {
      if (effortLabel) parts.push(effortLabel)
      if (selectedCursor.fast) parts.push('Fast')
    } else {
      if (effortLabel) parts.push(effortLabel)
      if (grokBuildFastSelected(effectiveSelectedId)) parts.push('Fast')
      else if (effectiveServiceTier === 'ultrafast') parts.push('Ultrafast')
      else if (effectiveServiceTier === 'fast') parts.push('Fast')
    }
    return parts.length > 0 ? parts.join(' · ') : null
  })()
  const mobileCostElevated =
    triggerCostMultiplier > 1 || (typeof selected?.cost_x === 'number' && selected.cost_x > 1)
  const disabled = Boolean(
    loading ||
      (!isDesktopEnv && effectiveModels.length === 0 && effectiveLockedModels.length === 0),
  )
  const isComposer = placement === 'composer'
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const viewportClass = useViewportClass()
  const shortViewport = useShortViewport()
  const baseUseSheet = viewportClass === 'compact' || shortViewport
  const [composerPlacement, setComposerPlacement] = useState<ComposerDynamicPlacement>(
    DEFAULT_COMPOSER_PLACEMENT,
  )
  const [uncontrolledSheetOpen, setUncontrolledSheetOpen] = useState(false)
  const sheetOpen = open ?? uncontrolledSheetOpen
  const forceSheet = !baseUseSheet && isComposer && composerPlacement.forceSheet
  const useSheet = baseUseSheet || forceSheet
  const [everOpened, setEverOpened] = useState(Boolean(open))
  const prevBaseUseSheetRef = useRef(baseUseSheet)
  useLayoutEffect(() => {
    if (sheetOpen) {
      setEverOpened(true)
      if (isComposer && !baseUseSheet) {
        setComposerPlacement(measureComposerPlacement(triggerRef.current))
      }
    }
  }, [sheetOpen, isComposer, baseUseSheet])
  useEffect(() => {
    if (prevBaseUseSheetRef.current !== baseUseSheet) {
      prevBaseUseSheetRef.current = baseUseSheet
      if (sheetOpen) {
        onOpenChange?.(false)
        if (open === undefined) setUncontrolledSheetOpen(false)
      }
    }
  }, [baseUseSheet, sheetOpen, open, onOpenChange])
  const setSheetOpen = (next: boolean) => {
    if (next) {
      setEverOpened(true)
      if (isComposer && !baseUseSheet) {
        setComposerPlacement(measureComposerPlacement(triggerRef.current))
      }
    }
    onOpenChange?.(next)
    if (open === undefined) setUncontrolledSheetOpen(next)
  }

  const selectedPromo = promoLabelOf(selected)
  const requestedCollabMode: CollabMode = collabMode ?? (swarmMode ? 'swarm' : 'solo')
  const swarmActive = requestedCollabMode === 'swarm' && swarmSupported === true
  const teamActive = requestedCollabMode === 'team'
  const advisorActive = requestedCollabMode === 'advisor'
  const activeCollabBadgeMode: Exclude<CollabMode, 'solo'> | null = swarmActive
    ? 'swarm'
    : teamActive
      ? 'team'
      : advisorActive
        ? 'advisor'
        : null
  const swarmRunningActive = Boolean(swarmRunning && swarmActive)

  const triggerButton = (
    <button
      ref={triggerRef}
      type="button"
      data-product-feature={PRODUCT_CAPABILITIES.models.id}
      data-placement={placement}
      disabled={disabled}
      aria-label="选择对话模型"
      aria-haspopup="menu"
      aria-expanded={useSheet ? sheetOpen : undefined}
      onPointerEnter={() => {
        void preloadModelSelectorPanel().catch(() => {})
      }}
      onFocus={() => {
        void preloadModelSelectorPanel().catch(() => {})
      }}
      onClick={baseUseSheet && !disabled ? () => setSheetOpen(true) : undefined}
      title={
        loading && selected
          ? '正在切换模型，请稍候'
          : selectedDegraded
            ? '当前模型暂不可用，点击更换'
            : swarmActive
              ? `${label} · 蜂群模式已开启`
              : teamActive
                ? `${label} · 圆桌模式已开启`
                : advisorActive
                  ? `${label} · 顾问模式已开启`
                  : hasCompactLabel
                    ? label
                    : undefined
      }
      aria-busy={loading || undefined}
      data-degraded={selectedDegraded ? 'true' : undefined}
      data-swarm-active={swarmActive ? 'true' : undefined}
      data-swarm-running={swarmRunningActive ? 'true' : undefined}
      data-collab-mode={activeCollabBadgeMode ?? undefined}
      className={cn(
        isComposer
          ? "oc-btn-tactile oc-spring-press relative flex h-8 min-w-0 max-w-full items-center gap-1 overflow-hidden rounded-full border border-border/70 bg-bg/70 px-2 text-caption font-medium text-fg outline-none sm:gap-1.5 sm:px-2.5 sm:text-meta hover:border-border-strong hover:bg-surface hover:text-fg hover:shadow-xs focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-surface oc-mobile-target [@media(hover:none)]:min-h-11"
          : 'oc-btn-tactile oc-spring-press flex min-h-11 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/80 bg-surface/85 px-3 py-1 text-section font-medium text-fg shadow-xs outline-none sm:min-h-10 sm:rounded-lg sm:border-border/60 sm:bg-surface/65 sm:px-2.5 sm:py-1.5 [@media(hover:none)]:min-h-11 hover:border-border-strong hover:bg-surface hover:text-fg hover:shadow-soft focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg',
        'disabled:pointer-events-none disabled:opacity-50',
        sheetOpen && 'border-border-strong bg-surface shadow-soft',
        swarmActive && 'oc-model-trigger-swarm',
        (teamActive || advisorActive) &&
          'border-fg/15 bg-surface shadow-[0_1px_2px_rgba(0,0,0,0.03)] dark:border-fg/18 dark:bg-fg/[0.06]',
      )}
    >
      {loading ? (
        <Loader2
          size={14}
          strokeWidth={1.75}
          className="shrink-0 animate-spin text-accent"
          aria-hidden
          data-testid="model-trigger-spinner"
        />
      ) : swarmActive && !selectedDegraded ? (
        <span
          className="relative inline-flex shrink-0 items-center justify-center"
          data-testid="model-trigger-swarm-icon"
        >
          <SolarIcon name="swarm" size={15} />
        </span>
      ) : teamActive && !selectedDegraded ? (
        <span className="relative inline-flex shrink-0 items-center justify-center" data-testid="model-trigger-collab-icon">
          <SolarIcon name="team" size={15} />
        </span>
      ) : advisorActive && !selectedDegraded ? (
        <span className="relative inline-flex shrink-0 items-center justify-center" data-testid="model-trigger-collab-icon">
          <SolarIcon name="advisor" size={15} />
        </span>
      ) : !selectedDegraded ? (
        <AtelierIcon name="sparkles" size={14} className="hidden shrink-0 text-accent/85 sm:block" />
      ) : null}
      {selectedDegraded && (
        <AlertTriangle
          size={13}
          strokeWidth={1.75}
          className="shrink-0 text-danger"
          aria-label="当前模型暂不可用"
          data-testid="model-trigger-degraded"
        />
      )}
      <span className={isComposer && mobileSpeedBadge
        ? 'grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1 leading-tight sm:contents'
        : 'contents'}
      >
        {hasCompactLabel ? (
          <>
            <span
              data-testid="model-trigger-label-mobile"
              className="min-w-0 truncate font-medium sm:hidden"
            >
              {mobileLabel}
            </span>
            <span
              className={cn(
                'hidden min-w-0 truncate font-medium sm:inline',
                isComposer ? 'sm:max-w-[180px] lg:max-w-[230px]' : 'sm:max-w-[220px] lg:max-w-[260px]',
              )}
            >
              {label}
            </span>
          </>
        ) : (
          <span
            className={cn(
              'min-w-0 truncate font-medium',
              isComposer ? 'sm:max-w-[180px] lg:max-w-[230px]' : 'sm:max-w-[220px] lg:max-w-[260px]',
            )}
          >
            {label}
          </span>
        )}
        <ModelTriggerStatusBadges
          loading={Boolean(loading)}
          hasSelected={Boolean(selected)}
          isComposer={isComposer}
          tierLabel={tierLabel}
          swarmActive={swarmActive}
          teamActive={teamActive}
          advisorActive={advisorActive}
          mobileSpeedBadge={mobileSpeedBadge}
          effortLabel={effortLabel}
        />
        <CostMark
          model={selected}
          multiplier={triggerCostMultiplier}
          className={cn(isComposer && !mobileCostElevated && 'hidden sm:inline')}
        />
      </span>
      <PromoBadge label={selectedPromo} className="hidden sm:inline-flex" />
      <ChevronDown
        size={14}
        strokeWidth={1.75}
        className={cn(
          'shrink-0 text-faint transition-transform duration-200 ease-spring',
          sheetOpen && 'rotate-180 text-fg',
        )}
      />
    </button>
  )

  const panelProps = {
    open: sheetOpen,
    onOpenChange: setSheetOpen,
    models: effectiveModels,
    lockedModels: effectiveLockedModels,
    selectedId: effectiveSelectedId,
    onSelect,
    onLockedSelect,
    executionEnv,
    onSwitchExecutionEnv,
    switchingExecutionEnv,
    effortSupported,
    effortActive,
    onSelectEffort,
    contextTier,
    onSelectContextTier,
    serviceTier,
    onSelectServiceTier,
    collabMode: requestedCollabMode,
    onSelectCollabMode,
    advisorModels,
    advisorModel,
    advisorUnavailableReason,
    advisorConsultParents,
    advisorConsultParentReason,
    advisorConsultAllowed,
    parentEngine,
    onSelectAdvisorModel,
    collabAsDefault,
    onCollabAsDefaultChange,
    collabSaveError,
    swarmSupported,
    swarmMode: swarmActive,
    swarmRunning: Boolean(swarmRunning),
    onSelectSwarmMode,
    label,
    tierLabel,
    shortViewport,
    viewportClass,
    effectiveMultiplier: triggerCostMultiplier,
    side: isComposer ? composerPlacement.side : ('bottom' as const),
    align: isComposer
      ? viewportClass === 'medium'
        ? ('center' as const)
        : ('end' as const)
      : ('start' as const),
  }

  return (
    <>
      {baseUseSheet ? (
        <>
          {triggerButton}
          {everOpened && <LazyModelSelectorPanel mode="sheet" {...panelProps} />}
        </>
      ) : (
        <>
          <DropdownMenu modal={false} open={sheetOpen && !forceSheet} onOpenChange={setSheetOpen}>
            <DropdownMenuTrigger asChild>{triggerButton}</DropdownMenuTrigger>
            {everOpened && !forceSheet && <LazyModelSelectorPanel mode="menu" {...panelProps} />}
          </DropdownMenu>
          {everOpened && forceSheet && <LazyModelSelectorPanel mode="sheet" {...panelProps} />}
        </>
      )}
      {onCancelSwitch && (
        <button
          type="button"
          data-testid="model-switch-cancel"
          onClick={onCancelSwitch}
          className={cn(
            'shrink-0 text-muted outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring',
            isComposer
              ? 'oc-mobile-target oc-model-switch-cancel h-8 rounded-full px-2 text-caption [@media(hover:none)]:min-h-11 [@media(hover:none)]:min-w-11'
              : 'min-h-11 rounded-xl px-2 text-meta',
          )}
        >
          取消
        </button>
      )}
    </>
  )
}

function ModelTriggerStatusBadges({
  loading,
  hasSelected,
  isComposer,
  tierLabel,
  swarmActive,
  teamActive,
  advisorActive,
  mobileSpeedBadge,
  effortLabel,
}: {
  loading: boolean
  hasSelected: boolean
  isComposer: boolean
  tierLabel: string | null
  swarmActive: boolean
  teamActive: boolean
  advisorActive: boolean
  mobileSpeedBadge: string | null
  effortLabel: string | null
}) {
  if (loading && hasSelected) {
    return (
      <span
        className={cn('text-faint', isComposer ? 'hidden shrink-0 sm:inline' : 'shrink-0')}
        data-testid="model-trigger-loading"
      >
        · 切换中…
      </span>
    )
  }
  const collabBadgeClass = cn(
    'oc-badge-craft inline-flex shrink-0 items-center rounded-full bg-fg/[0.065] py-0.5 text-micro font-medium leading-none text-fg/80 dark:bg-fg/[0.11] dark:text-fg/85',
    isComposer ? 'px-1 sm:px-1.5' : 'px-1.5',
    isComposer && mobileSpeedBadge && 'max-sm:hidden',
  )
  return (
    <>
      {tierLabel && (
        <span className="hidden shrink-0 text-meta font-normal text-muted sm:inline" data-testid="model-trigger-tier">
          · {tierLabel}
        </span>
      )}
      {swarmActive && (
        <span data-testid="model-trigger-swarm-badge" className={collabBadgeClass}>
          蜂群
        </span>
      )}
      {teamActive && (
        <span data-testid="model-trigger-collab-badge" className={collabBadgeClass}>
          圆桌
        </span>
      )}
      {advisorActive && (
        <span data-testid="model-trigger-collab-badge" className={collabBadgeClass}>
          顾问
        </span>
      )}
      {mobileSpeedBadge && (
        <span
          data-testid="model-trigger-speed-mobile"
          className={cn(
            'oc-badge-craft inline-flex shrink-0 items-center rounded-full bg-accent-soft py-0.5 text-micro font-semibold leading-none tabular-nums text-accent sm:hidden',
            isComposer ? 'px-1 max-sm:order-last max-sm:col-span-2 max-sm:justify-self-center' : 'px-1.5',
          )}
        >
          {mobileSpeedBadge}
        </span>
      )}
      {!mobileSpeedBadge && effortLabel && (
        <span
          data-testid="model-trigger-effort-mobile"
          className="oc-badge-craft inline-flex shrink-0 items-center rounded-full bg-fg/[0.055] px-1 py-0.5 text-micro font-medium leading-none text-muted sm:hidden"
        >
          {effortLabel}
        </span>
      )}
    </>
  )
}
