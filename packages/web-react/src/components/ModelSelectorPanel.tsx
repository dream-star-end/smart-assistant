import { COLLAPSED_CONTEXT_FAMILY_GROUP_LABEL, type ContextTierFamily, type CursorContextTier, type CursorEngineFamilyId, DEFAULT_CURSOR_CONTEXT_TIER, type PlatformReasoningEffort, contextFamilyByModelId, cursorFamilySupportsContextTier, cursorFamilySupportsFast } from "@openclaude/protocol/engineModels";
import { type ServiceTier, serviceTierBillingMultiplierNumber } from "@openclaude/protocol/serviceTiers";
import { AlertTriangle, Check, ChevronDown, ChevronRight, Lock } from 'lucide-react'
import { type CSSProperties, type ReactNode, type RefObject, useEffect, useRef, useState } from 'react'
import type { ViewportClass } from '../hooks/useMdViewport'
import type { AdvisorModelOption, CollabMode } from '../lib/collaborationConfig'
import {
  GROK_BUILD_FAST_MODEL_ID,
  GROK_BUILD_MODEL_ID,
  type ModelPickerRow,
  availableCursorEfforts,
  type ContextPickerTier,
  cursorPickerDef,
  isGrokBuildCatalogId,
  longContextCostConfirmationRequired,
  modelPickerRows,
  partitionCollapsedRows,
  resolveContextPickerSelection,
  resolveCursorPickerSelection,
} from '../lib/cursorModelPicker'
import { type ExecutionEnv, filterModelsForExecutionEnv } from '../lib/modelExecutionEnv'
import { useDeveloperMode } from '../lib/developerMode'
import { type SessionEffort, sessionServiceTiersFor } from '../lib/modelPreferences'
import { readRecentModels, writeRecentModel } from '../lib/recentModels'
import type { LockedPublicModel, PublicModel } from '../lib/types'
import { cn } from '../lib/utils'
import {
  LONG_CONTEXT_CANCEL_TEXT,
  LONG_CONTEXT_CONFIRM_TEXT,
  LONG_CONTEXT_CONFIRM_TITLE,
  LongContextCostWarning,
} from './LongContextCostWarning'
import { isDegraded, modelLabel, type LockedSelectInfo } from "./modelSelectorMeta"
import {
  CostMark,
  ModelNameWithTags,
  ModelSelectorExtras,
} from './ModelSelectorExtras'
import {
  MODEL_FAMILY_GROUP_LABELS,
  ModelPickerDoneBar,
  ModelPickerSearchBox,
  ModelPickerSearchEmpty,
  ModelSelectorDesktopEmpty,
  ModelSelectorDesktopEnvBanner,
  PickerItem,
  PickerLabel,
  PickerSeparator,
  type PickerMode,
  groupUsableByFamily,
  isDegradedRow,
  isLockedRow,
  lockedPlainLabel,
  matchesModelPickerRow,
  promoLabelOf,
  rowFamily,
  rowKey,
} from './ModelSelectorSearch'
import { ModelPickerSheetHeader } from './ModelSelectorSheetHeader'
import './modelSelector.css'
import {
  Badge,
  DropdownMenuContent,
  Sheet,
  useConfirm,
} from './ui'
import { SolarIcon } from './ui/SolarIcons'
import { ModelFamilyIcon, detectModelFamily } from './ui/ModelFamilyIcons'
import { isAntigravityModelForUi } from '../lib/chat/swarmDetect'

type ShortViewportTab = 'models' | 'extras'

export type ModelSelectorPanelProps = {
  mode: PickerMode
  open: boolean
  onOpenChange: (open: boolean) => void
  models: PublicModel[]
  lockedModels: LockedPublicModel[]
  selectedId?: string
  onSelect: (id: string) => void
  onLockedSelect?: (info: LockedSelectInfo) => void
  /** @deprecated OCV5-1053: 团队模式不再锁死模型选择器；保留可选类型避免外部调用方破坏。 */
  teamEngineActive?: boolean
  effortSupported?: readonly string[]
  effortActive?: SessionEffort | null
  onSelectEffort?: (value: SessionEffort | null) => void
  contextTier?: CursorContextTier | null
  onSelectContextTier?: (tier: CursorContextTier) => void
  serviceTier?: ServiceTier | null
  onSelectServiceTier?: (tier: ServiceTier | null) => void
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
  swarmSupported?: boolean
  swarmMode?: boolean
  swarmRunning?: boolean
  onSelectSwarmMode?: (enabled: boolean) => void
  label: string
  tierLabel: string | null
  shortViewport?: boolean
  viewportClass?: ViewportClass
  effectiveMultiplier?: number
  /** 桌面端下拉展开方向（顶栏向下 bottom / 输入坞底栏向上 top）。 */
  side?: 'top' | 'bottom'
  /** 桌面端下拉水平对齐（顶栏左对齐 start / 中屏居中 center / 输入坞右侧右对齐 end）。 */
  align?: 'start' | 'center' | 'end'
  /** 当前执行环境：desktop 时严格仅显示远程服务池模型并展示顶部提示条。 */
  executionEnv?: ExecutionEnv
  /** 快捷切换执行环境回调（用于本机提示条与空态「切到云端容器」）。 */
  onSwitchExecutionEnv?: (next: ExecutionEnv) => void
  switchingExecutionEnv?: boolean
}

function formatContextWindowForUser(tokens: number): string {
  const approxChars = Math.max(1_000, Math.round(tokens * 0.75))
  if (approxChars >= 10_000) {
    const wan = (approxChars / 10_000).toFixed(1).replace(/\.0$/, '')
    return `单次可处理约 ${wan} 万字`
  }
  return `单次可处理约 ${approxChars.toLocaleString('zh-CN')} 字`
}

function PromoBadge({ label, className }: { label?: string; className?: string }) {
  if (!label) return null
  return <Badge tone="warning" className={className}>{label}</Badge>
}

/**
 * ModelSelector 弹层 / BottomSheet 主体（懒加载块，见 lazyModelSelectorPanel.tsx）：
 * - 手机 `<640px`：固定双区 BottomSheet（85vh / 85dvh），中区独立滚动模型列表 + 底部紧凑参数坞（上限 min(40dvh, 22rem)）；
 * - 矮屏 `≤560px`（横屏手机/矮分屏）：自动切入 BottomSheet 顶部 2-Tab `[模型 | 执行参数]`（无 `sm:hidden`）；
 * - 平板/折叠屏/桌面 `≥640px && >560px`：左右双栏 Popover（左 56% 列表 `min-h-[14rem]` + 右 44% 参数），无参数回退单栏。
 */
export function ModelSelectorPanel({
  mode,
  open,
  onOpenChange,
  models: rawModels,
  lockedModels: rawLockedModels,
  selectedId,
  onSelect,
  onLockedSelect,
  teamEngineActive,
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
  label,
  tierLabel,
  shortViewport = false,
  viewportClass = 'compact',
  effectiveMultiplier = 1,
  side = 'bottom',
  align = 'start',
  executionEnv = 'cloud',
  onSwitchExecutionEnv,
  switchingExecutionEnv = false,
}: ModelSelectorPanelProps) {
  void teamEngineActive
  const [developerMode] = useDeveloperMode()
  const isDesktopEnv = executionEnv === 'desktop'
  const models = isDesktopEnv ? filterModelsForExecutionEnv(rawModels, 'desktop') : rawModels
  const lockedModels = isDesktopEnv
    ? filterModelsForExecutionEnv(rawLockedModels, 'desktop')
    : rawLockedModels
  const selected = models.find((m) => m.id === selectedId)
  const selectedCursor = cursorPickerDef(
    selected ?? (selectedId ? { id: selectedId } : null),
  )
  const selectedContext = contextFamilyByModelId(selectedId)
  const selectedDegraded = selected ? isDegraded(selected) : false
  const hasAlternatives = models.some((m) => !isDegraded(m) && m.id !== selectedId)
  const availableServiceTiers = sessionServiceTiersFor(selected, executionEnv)
  const showServiceTiers = availableServiceTiers.length > 0 && onSelectServiceTier != null
  const effectiveServiceTier = serviceTier && availableServiceTiers.includes(serviceTier) ? serviceTier : null
  const fastTierMult = serviceTierBillingMultiplierNumber(selectedId, 'fast')
  const ultraTierMult = serviceTierBillingMultiplierNumber(selectedId, 'ultrafast')

  const rows = modelPickerRows(models, lockedModels)
  const {
    visible: visibleRows,
    collapsed: collapsedRows,
    selectedInCollapsed,
  } = partitionCollapsedRows(rows, selectedId)
  const [collapsedOpen, setCollapsedOpen] = useState(selectedInCollapsed)
  useEffect(() => {
    if (selectedInCollapsed) setCollapsedOpen(true)
  }, [selectedInCollapsed])
  const showCollapsedGroup = collapsedRows.length > 0
  const [, setRecentTick] = useState(0)

  const recentRows = (() => {
    const seen = new Set<string>()
    const out: typeof rows = []
    for (const id of readRecentModels()) {
      if (id === selectedId) continue
      if (!models.some((m) => m.id === id)) continue
      if (lockedModels.some((m) => m.id === id)) continue
      const row = rows.find((item) => {
        if (item.kind === 'plain') return item.model.id === id
        if (
          item.kind === 'cursor-family' ||
          item.kind === 'context-family' ||
          item.kind === 'grok-build-family'
        ) {
          return item.row.members.some((m) => m.id === id)
        }
        return false
      })
      if (!row) continue
      if (row.kind === 'cursor-family' && selectedCursor && row.row.family === selectedCursor.family) continue
      if (row.kind === 'context-family' && selectedContext && row.row.family === selectedContext.family) continue
      if (row.kind === 'grok-build-family' && isGrokBuildCatalogId(selectedId)) continue
      const ident =
        row.kind === 'plain'
          ? `plain:${row.model.id}`
          : row.kind === 'cursor-family' ||
              row.kind === 'context-family' ||
              row.kind === 'grok-build-family'
            ? `${row.kind}:${row.row.family}`
            : `other:${id}`
      if (seen.has(ident)) continue
      seen.add(ident)
      out.push(row)
    }
    return out
  })()

  const selectedFamilyRow = rows.find(
    (row) => row.kind === 'cursor-family' && row.row.family === selectedCursor?.family,
  )
  const cursorMembers =
    selectedFamilyRow && selectedFamilyRow.kind === 'cursor-family'
      ? selectedFamilyRow.row.members
      : []
  const cursorEfforts = availableCursorEfforts(cursorMembers)
  const showCursorEffort = selectedCursor != null && cursorEfforts.length > 0
  const showCursorFast =
    selectedCursor != null &&
    selectedCursor.family !== 'auto' &&
    cursorFamilySupportsFast(selectedCursor.family) &&
    cursorMembers.some((member) => cursorPickerDef(member)?.fast)
  const showGrokFast =
    isGrokBuildCatalogId(selectedId) &&
    models.some((model) => model.id === GROK_BUILD_MODEL_ID) &&
    models.some((model) => model.id === GROK_BUILD_FAST_MODEL_ID)
  const selectedContextRow = rows.find(
    (row) => row.kind === 'context-family' && row.row.family === selectedContext?.family,
  )
  const contextMembers =
    selectedContextRow && selectedContextRow.kind === 'context-family'
      ? selectedContextRow.row.members
      : []
  const showContextTier = selectedContext != null && contextMembers.length > 1
  const showCursorContextTier =
    selectedCursor != null &&
    cursorFamilySupportsContextTier(selectedCursor.family) &&
    onSelectContextTier != null
  const activeCursorContextTier: CursorContextTier = contextTier ?? DEFAULT_CURSOR_CONTEXT_TIER
  const showPlatformEffort =
    !selectedCursor && Boolean(effortSupported && effortSupported.length > 0 && onSelectEffort)
  const showCollabMode = Boolean(onSelectCollabMode)
  const showSwarmMode = Boolean(!showCollabMode && swarmSupported && onSelectSwarmMode)

  const hasExtras =
    showCursorEffort ||
    showCursorFast ||
    showGrokFast ||
    showServiceTiers ||
    showCursorContextTier ||
    showContextTier ||
    showPlatformEffort ||
    showCollabMode ||
    showSwarmMode

  const [shortTab, setShortTab] = useState<ShortViewportTab>('models')
  const [searchQuery, setSearchQuery] = useState('')
  const listContainerRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    if (open || !hasExtras) setShortTab('models')
    if (!open) setSearchQuery('')
  }, [open, hasExtras])

  const [confirmLongContext, confirmLongContextEl] = useConfirm()

  const keepOpenOnModelSelect = hasExtras && (mode === 'menu' || viewportClass !== 'compact')

  const rememberAndSelect = (
    id: string,
    event?: { preventDefault: () => void },
    keepOpen: boolean = keepOpenOnModelSelect,
  ) => {
    writeRecentModel(id)
    setRecentTick((n) => n + 1)
    onSelect(id)
    if (keepOpen) {
      event?.preventDefault()
    } else {
      onOpenChange(false)
    }
  }

  const selectCursor = (
    family: CursorEngineFamilyId,
    members: PublicModel[],
    next?: { effort?: PlatformReasoningEffort | null; fast?: boolean },
    event?: { preventDefault: () => void },
  ) => {
    const id = resolveCursorPickerSelection(members, family, selectedId, next)
    if (id) rememberAndSelect(id, event, next != null ? true : keepOpenOnModelSelect)
  }

  const selectContext = async (
    spec: ContextTierFamily,
    members: PublicModel[],
    next?: ContextPickerTier,
  ) => {
    const id = resolveContextPickerSelection(members, spec, selectedId, next)
    if (!id || id === selectedId) return
    if (longContextCostConfirmationRequired(selectedId, id)) {
      onOpenChange(false)
      const confirmed = await confirmLongContext({
        title: LONG_CONTEXT_CONFIRM_TITLE,
        body: <LongContextCostWarning />,
        confirmText: LONG_CONTEXT_CONFIRM_TEXT,
        cancelText: LONG_CONTEXT_CANCEL_TEXT,
      })
      if (!confirmed) return
    }
    rememberAndSelect(id, undefined, next != null ? true : keepOpenOnModelSelect)
  }

  let staggerSeq = 0
  const nextStaggerStyle = (): CSSProperties => {
    const idx = Math.min(staggerSeq, 10)
    staggerSeq += 1
    return { '--stagger-i': idx } as CSSProperties
  }

  const renderRow = (row: ModelPickerRow, keyPrefix = '') => {
    const isMenu = mode === 'menu'
    const family = rowFamily(row)
    const rowBadge = (active: boolean, locked = false) => (
      <span
        aria-hidden
        className={cn(
          'oc-icon-badge rounded-sm',
          isMenu ? 'size-6' : 'size-7',
          active && !locked && 'oc-icon-badge-accent oc-breathe-aura',
          locked && 'opacity-70',
        )}
      >
        <ModelFamilyIcon family={family} size={isMenu ? 14 : 15} />
      </span>
    )
    const baseRowCls = cn(
      'model-picker-row oc-spring-press oc-stagger-in justify-between rounded-md',
      isMenu ? 'min-h-8 gap-2 px-2 py-1' : 'gap-2.5',
    )
    const rowLeadCls = cn('flex min-w-0 items-center', isMenu ? 'gap-2' : 'gap-2.5')
    const activeRowCls = 'model-picker-row-active font-medium text-fg'
    const checkMark = (
      <span
        aria-hidden
        className={cn(
          'model-picker-check flex shrink-0 items-center justify-center rounded-full',
          isMenu ? 'size-4' : 'size-5',
        )}
      >
        <Check size={isMenu ? 11 : 12} strokeWidth={2.4} />
      </span>
    )
    const rowStyle = nextStaggerStyle()

    if (row.kind === 'plain') {
      const m = row.model
      const active = m.id === selectedId
      const degraded = isDegraded(m)
      const raw = modelLabel(m)
      const supportsSwarm = isAntigravityModelForUi(m.id, models)
      return (
        <PickerItem
          mode={mode}
          key={`${keyPrefix}${m.id}`}
          data-model-id={m.id}
          disabled={degraded}
          title={raw}
          style={rowStyle}
          onSelect={degraded ? undefined : (event) => rememberAndSelect(m.id, event)}
          className={cn(baseRowCls, active && !degraded && activeRowCls)}
        >
          <span className={rowLeadCls}>
            {rowBadge(active && !degraded)}
            <ModelNameWithTags rawLabel={raw} modelId={m.id} family={family} />
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {supportsSwarm && !degraded && (
              <span
                data-testid="model-row-swarm-capable"
                title="支持蜂群模式"
                aria-label="支持蜂群模式"
                className={cn(
                  'inline-flex shrink-0 items-center justify-center',
                  active && swarmMode ? 'text-accent' : 'text-accent/75',
                )}
              >
                <SolarIcon name="swarm" size={13} />
              </span>
            )}
            <CostMark model={m} />
            <PromoBadge label={promoLabelOf(m)} />
            {degraded && <Badge tone="danger">暂不可用</Badge>}
            {active && !degraded && checkMark}
          </span>
        </PickerItem>
      )
    }
    if (row.kind === 'context-family') {
      const familyActive = selectedContext?.family === row.row.family
      const representative =
        resolveContextPickerSelection(row.row.members, row.row.spec, selectedId) ??
        row.row.members[0]?.id
      const representativeModel = row.row.members.find((item) => item.id === representative)
      const degraded = row.row.members.every(isDegraded)
      const raw = row.row.label
      return (
        <PickerItem
          mode={mode}
          key={`${keyPrefix}${row.row.family}`}
          data-model-id={representative}
          data-context-family={row.row.family}
          disabled={degraded}
          title={raw}
          style={rowStyle}
          onSelect={
            degraded
              ? undefined
              : (event) => {
                  if (keepOpenOnModelSelect) event.preventDefault()
                  void selectContext(row.row.spec, row.row.members)
                }
          }
          className={cn(baseRowCls, familyActive && !degraded && activeRowCls)}
        >
          <span className={rowLeadCls}>
            {rowBadge(familyActive && !degraded)}
            <ModelNameWithTags rawLabel={raw} modelId={representative} family={family} />
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <CostMark model={representativeModel} />
            <PromoBadge label={promoLabelOf(representativeModel)} />
            {degraded && <Badge tone="danger">暂不可用</Badge>}
            {familyActive && !degraded && checkMark}
          </span>
        </PickerItem>
      )
    }
    if (row.kind === 'locked-plain') {
      const locked = row.model
      const labelText = lockedPlainLabel(locked)
      return (
        <PickerItem
          mode={mode}
          key={`${keyPrefix}locked-${locked.id}`}
          data-model-id={locked.id}
          data-locked="true"
          title={labelText}
          style={rowStyle}
          onSelect={() => {
            onLockedSelect?.({
              label: labelText,
              minPlanCode: locked.min_plan_code,
              minPlanName: locked.min_plan_name,
              modelId: locked.id,
            })
            onOpenChange(false)
          }}
          className={cn(baseRowCls, 'text-muted')}
        >
          <span className={rowLeadCls}>
            {rowBadge(false, true)}
            <ModelNameWithTags rawLabel={labelText} modelId={locked.id} family={family} />
            <span className="sr-only">（需升级解锁）</span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <Lock size={12} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
            <CostMark model={locked} />
            <PromoBadge label={promoLabelOf(locked)} />
          </span>
        </PickerItem>
      )
    }
    if (row.kind === 'grok-build-family') {
      const familyActive = isGrokBuildCatalogId(selectedId)
      const representative = familyActive
        ? selectedId
        : (row.row.members.find((member) => member.id === GROK_BUILD_MODEL_ID)?.id ??
          row.row.members[0]?.id)
      const representativeModel = row.row.members.find((item) => item.id === representative)
      const degraded = row.row.members.every(isDegraded)
      const raw = row.row.label
      return (
        <PickerItem
          mode={mode}
          key={`${keyPrefix}${row.row.family}`}
          data-model-id={representative}
          data-grok-family={row.row.family}
          disabled={degraded}
          title={raw}
          style={rowStyle}
          onSelect={
            degraded
              ? undefined
              : (event) => {
                  if (representative) rememberAndSelect(representative, event)
                }
          }
          className={cn(baseRowCls, familyActive && !degraded && activeRowCls)}
        >
          <span className={rowLeadCls}>
            {rowBadge(familyActive && !degraded)}
            <ModelNameWithTags rawLabel={raw} modelId={representative} family={family} />
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <CostMark model={representativeModel} />
            <PromoBadge label={promoLabelOf(representativeModel)} />
            {degraded && <Badge tone="danger">暂不可用</Badge>}
            {familyActive && !degraded && checkMark}
          </span>
        </PickerItem>
      )
    }
    if (row.kind === 'locked-cursor-family') {
      const raw = row.row.label
      return (
        <PickerItem
          mode={mode}
          key={`${keyPrefix}locked-family-${row.row.family}`}
          data-model-id={row.row.representative.id}
          data-cursor-family={row.row.family}
          data-locked="true"
          title={raw}
          style={rowStyle}
          onSelect={() => {
            onLockedSelect?.({
              label: raw,
              minPlanCode: row.row.minPlanCode,
              minPlanName: row.row.minPlanName,
              modelId: row.row.representative.id,
            })
            onOpenChange(false)
          }}
          className={cn(baseRowCls, 'text-muted')}
        >
          <span className={rowLeadCls}>
            {rowBadge(false, true)}
            <ModelNameWithTags
              rawLabel={raw}
              modelId={row.row.representative.id}
              family={family}
            />
            <span className="sr-only">（需升级解锁）</span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            <Lock size={12} strokeWidth={1.75} className="shrink-0 text-faint" aria-hidden />
            <CostMark model={row.row.representative} />
            <PromoBadge label={promoLabelOf(row.row.representative)} />
          </span>
        </PickerItem>
      )
    }
    const familyActive = selectedCursor?.family === row.row.family
    const representative =
      resolveCursorPickerSelection(row.row.members, row.row.family, selectedId) ??
      row.row.members[0]?.id
    const representativeModel = row.row.members.find((item) => item.id === representative)
    const degraded = row.row.members.every(isDegraded)
    const raw = row.row.label
    return (
      <PickerItem
        mode={mode}
        key={`${keyPrefix}${row.row.family}`}
        data-model-id={representative}
        data-cursor-family={row.row.family}
        disabled={degraded}
        title={raw}
        style={rowStyle}
        onSelect={degraded ? undefined : (event) => selectCursor(row.row.family, row.row.members, undefined, event)}
        className={cn(baseRowCls, familyActive && !degraded && activeRowCls)}
      >
        <span className={rowLeadCls}>
          {rowBadge(familyActive && !degraded)}
          <ModelNameWithTags rawLabel={raw} modelId={representative} family={family} />
        </span>
        <span className="flex shrink-0 items-center gap-1.5">
          <CostMark model={representativeModel} />
          <PromoBadge label={promoLabelOf(representativeModel)} />
          {degraded && <Badge tone="danger">暂不可用</Badge>}
          {familyActive && !degraded && checkMark}
        </span>
      </PickerItem>
    )
  }

  const isSearching = searchQuery.trim().length > 0
  const recentKeySet = new Set(recentRows.map(rowKey))
  const baseVisibleRows = isSearching
    ? rows.filter((r) => matchesModelPickerRow(r, searchQuery, models, executionEnv))
    : visibleRows.filter((r) => !recentKeySet.has(rowKey(r)))
  const dedupedVisibleRows = baseVisibleRows
  const dedupedCollapsedRows = isSearching
    ? []
    : collapsedRows.filter((r) => !recentKeySet.has(rowKey(r)))
  const usableVisibleRows = dedupedVisibleRows.filter((r) => !isLockedRow(r) && !isDegradedRow(r))
  const lockedVisibleRows = dedupedVisibleRows.filter(isLockedRow)
  const degradedVisibleRows = dedupedVisibleRows.filter(isDegradedRow)
  const familyGroups = groupUsableByFamily(usableVisibleRows)
  const showFamilyGroups = familyGroups.length >= 2 && usableVisibleRows.length >= 3
  const desktopEmpty = isDesktopEnv && rows.length === 0
  const searchEmpty = !desktopEmpty && isSearching && dedupedVisibleRows.length === 0

  const desktopEnvBanner = isDesktopEnv ? (
    <ModelSelectorDesktopEnvBanner
      onSwitchExecutionEnv={onSwitchExecutionEnv}
      switchingExecutionEnv={switchingExecutionEnv}
    />
  ) : null

  const searchBar = desktopEmpty ? null : (
    <ModelPickerSearchBox
      value={searchQuery}
      onChange={setSearchQuery}
      listContainerRef={listContainerRef}
    />
  )

  // Catalog hints only. Never infer capabilities from the model ID or change routing here.
  const hints = [
    selected?.supports_vision === true ? '支持看图' : selected?.supports_vision === false ? '不支持看图' : null,
    selected?.context_window && selected.context_window > 0
      ? developerMode
        ? `上下文 ${selected.context_window.toLocaleString('zh-CN')} tokens`
        : formatContextWindowForUser(selected.context_window)
      : null,
  ].filter(Boolean)
  const notes = selectedDegraded ? (
    <div
      role="note"
      className="oc-callout oc-callout-danger mx-2 my-1.5 shrink-0 rounded-md px-3 py-2 text-caption leading-relaxed"
    >
      <span className="flex items-center gap-1.5 font-semibold text-danger">
        <AlertTriangle size={13} strokeWidth={1.75} className="shrink-0" /> 当前模型暂不可用
      </span>
      <span className="mt-0.5 block text-muted">
        {hasAlternatives
          ? '该服务商暂时降级，建议改用下方可用模型。'
          : '该服务商暂时降级，暂无同类可用模型，请稍后重试。'}
      </span>
    </div>
  ) : hints.length ? (
    <p className="mx-3 my-1 shrink-0 text-caption leading-relaxed text-muted" data-testid="model-capabilities">
      当前模型 · {hints.join(' · ')}
    </p>
  ) : null

  const list = desktopEmpty ? (
    <ModelSelectorDesktopEmpty
      onSwitchExecutionEnv={onSwitchExecutionEnv}
      switchingExecutionEnv={switchingExecutionEnv}
    />
  ) : searchEmpty ? (
    <ModelPickerSearchEmpty onClear={() => setSearchQuery('')} />
  ) : (
    <>
      {!isSearching && recentRows.length > 0 && (
        <>
          <PickerLabel
            mode={mode}
            data-recent-group="true"
            className="model-picker-group-label text-caption font-semibold uppercase tracking-wider text-faint"
          >
            最近
          </PickerLabel>
          {recentRows.map((row) => renderRow(row, 'recent-'))}
          <PickerSeparator mode={mode} />
        </>
      )}
      {showFamilyGroups ? (
        <>
          {familyGroups.map((group) => (
            <div key={`family-group-${group.family}`} className="space-y-0.5">
              <PickerLabel
                mode={mode}
                data-family-group={group.family}
                className="model-picker-group-label px-2 pb-0.5 pt-1 text-caption font-semibold uppercase tracking-wider text-faint"
              >
                {MODEL_FAMILY_GROUP_LABELS[group.family]}
              </PickerLabel>
              {group.rows.map((row) => renderRow(row, ''))}
            </div>
          ))}
          {(lockedVisibleRows.length > 0 || degradedVisibleRows.length > 0) && (
            <>
              <PickerSeparator mode={mode} />
              {lockedVisibleRows.map((row) => renderRow(row, ''))}
              {degradedVisibleRows.map((row) => renderRow(row, ''))}
            </>
          )}
        </>
      ) : (
        dedupedVisibleRows.map((row) => renderRow(row, ''))
      )}
      {dedupedCollapsedRows.length > 0 && showCollapsedGroup && (
        <>
          <PickerSeparator mode={mode} />
          <PickerItem
            mode={mode}
            data-collapsed-group={collapsedOpen ? 'open' : 'closed'}
            aria-expanded={collapsedOpen}
            onSelect={(event) => {
              event.preventDefault()
              setCollapsedOpen((cur) => !cur)
            }}
            className={cn(
              'oc-spring-press justify-between rounded-md text-muted',
              mode === 'menu' && 'min-h-8 px-2 py-1',
            )}
          >
            <span className="flex items-center gap-1.5">
              {collapsedOpen ? (
                <ChevronDown size={14} strokeWidth={1.75} className="shrink-0" aria-hidden />
              ) : (
                <ChevronRight size={14} strokeWidth={1.75} className="shrink-0" aria-hidden />
              )}
              <span>{COLLAPSED_CONTEXT_FAMILY_GROUP_LABEL}</span>
            </span>
            <span className="text-caption font-normal tabular-nums text-faint">
              {dedupedCollapsedRows.length} 个
            </span>
          </PickerItem>
          {collapsedOpen && dedupedCollapsedRows.map((row) => renderRow(row, ''))}
        </>
      )}
    </>
  )

  const sharedExtrasProps = {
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
    selectedContext: selectedContextRow?.kind === 'context-family' ? selectedContextRow.row.spec : null,
    contextMembers,
    showPlatformEffort,
    effortSupported,
    effortActive,
    showCollabMode,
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
    swarmSupported,
    showSwarmMode,
    swarmMode: Boolean(swarmMode),
    swarmRunning: Boolean(swarmRunning),
    onOpenChange,
    onRememberAndSelect: rememberAndSelect,
    onSelectCursor: selectCursor,
    onSelectContext: selectContext,
    onSelectEffort,
    onSelectContextTier,
    onSelectServiceTier,
    onSelectCollabMode,
    onSelectAdvisorModel,
    onCollabAsDefaultChange,
    onSelectSwarmMode,
  }

  const selectedFamily = detectModelFamily(`${selectedId ?? ''} ${label}`)

  if (mode === 'sheet') {
    const useShortTabs = shortViewport && hasExtras
    const useWideSheetShell = !shortViewport && viewportClass !== 'compact'
    const useWideTwoColSheet = useWideSheetShell && hasExtras
    return (
      <>
        <Sheet
          open={open}
          onOpenChange={onOpenChange}
          side="bottom"
          srTitle="选择对话模型"
          closeButton
          closeLabel="关闭"
          className={cn(
            'model-picker-sheet overflow-hidden',
            shortViewport && 'model-picker-sheet-short',
            useWideSheetShell &&
              cn(
                'model-picker-sheet-wide mx-auto rounded-t-2xl border-x border-border',
                useWideTwoColSheet
                  ? 'max-w-[min(680px,calc(100vw-24px))]'
                  : 'max-w-[min(460px,calc(100vw-24px))]',
              ),
          )}
        >
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="model-picker-sheet">
            <ModelPickerSheetHeader
              selectedFamily={selectedFamily}
              label={label}
              tierLabel={tierLabel}
              selectedId={selectedId}
              selected={selected}
              effectiveMultiplier={effectiveMultiplier}
              swarmMode={swarmMode}
              collabMode={collabMode}
              swarmSupported={swarmSupported}
            />

            {useShortTabs ? (
              <>
                <div className="shrink-0 border-b border-border/70 px-3 py-2">
                  <div
                    role="tablist"
                    aria-label="模型选择器分区"
                    data-testid="model-picker-short-tabs"
                    className="oc-surface-recessed flex gap-1 rounded-md p-1"
                  >
                    <button
                      id="model-picker-tab-models"
                      type="button"
                      role="tab"
                      data-testid="model-picker-tab-models"
                      aria-selected={shortTab === 'models'}
                      aria-controls="model-picker-panel-models"
                      onClick={() => setShortTab('models')}
                      className={cn(
                        'oc-btn-tactile oc-spring-press min-h-9 flex-1 rounded-sm px-3 py-1 text-meta font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11',
                        shortTab === 'models'
                          ? 'oc-segmented-thumb text-fg'
                          : 'text-muted hover:text-fg',
                      )}
                    >
                      模型
                    </button>
                    <button
                      id="model-picker-tab-extras"
                      type="button"
                      role="tab"
                      data-testid="model-picker-tab-extras"
                      aria-selected={shortTab === 'extras'}
                      aria-controls="model-picker-panel-extras"
                      onClick={() => setShortTab('extras')}
                      className={cn(
                        'oc-btn-tactile oc-spring-press min-h-9 flex-1 rounded-sm px-3 py-1 text-meta font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-11',
                        shortTab === 'extras'
                          ? 'oc-segmented-thumb text-fg'
                          : 'text-muted hover:text-fg',
                      )}
                    >
                      执行参数
                    </button>
                  </div>
                </div>
                {shortTab === 'models' ? (
                  <div
                    id="model-picker-panel-models"
                    role="tabpanel"
                    aria-labelledby="model-picker-tab-models"
                    className="flex min-h-0 flex-1 flex-col"
                  >
                    {desktopEnvBanner}
                    {searchBar}
                    <div
                      ref={listContainerRef}
                      role="menu"
                      data-testid="model-picker-sheet-scroll"
                      className="model-picker-sheet-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2.5 py-2.5"
                    >
                      {notes}
                      {list}
                    </div>
                  </div>
                ) : (
                  <div
                    id="model-picker-panel-extras"
                    role="tabpanel"
                    aria-labelledby="model-picker-tab-extras"
                    data-testid="model-picker-extras-panel"
                    className="model-picker-sheet-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-3.5 py-3"
                  >
                    <ModelSelectorExtras layout="tab" {...sharedExtrasProps} />
                  </div>
                )}
                <ModelPickerDoneBar onDone={() => onOpenChange(false)} className="bg-bg/85" />
              </>
            ) : useWideTwoColSheet ? (
              <div
                data-testid="model-picker-sheet-two-col"
                className="flex min-h-0 flex-1 flex-row divide-x divide-border/80"
              >
                <div
                  data-testid="model-picker-list-col"
                  className="flex min-h-[14rem] min-w-0 flex-[55_1_0%] flex-col"
                >
                  <PickerLabel
                    mode="sheet"
                    className="shrink-0 border-b border-border/70 px-3.5 py-2 text-caption font-semibold uppercase tracking-wider text-faint"
                  >
                    对话模型
                  </PickerLabel>
                  {desktopEnvBanner}
                  {searchBar}
                  {notes}
                  <div
                    ref={listContainerRef}
                    role="menu"
                    data-testid="model-picker-sheet-scroll"
                    className="model-picker-sheet-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2.5 py-2"
                  >
                    {list}
                  </div>
                </div>
                <div
                  data-testid="model-picker-extras-col"
                  className="flex min-h-[14rem] min-w-0 flex-[45_1_0%] flex-col bg-bg/45"
                >
                  <ModelSelectorExtras layout="column" {...sharedExtrasProps} />
                </div>
              </div>
            ) : (
              <>
                {desktopEnvBanner}
                {searchBar}
                <div
                  ref={listContainerRef}
                  role="menu"
                  data-testid="model-picker-sheet-scroll"
                  className="model-picker-sheet-scroll min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-2.5 py-2.5"
                >
                  {notes}
                  {list}
                </div>
                {hasExtras && (
                  <>
                    <div
                      role="region"
                      aria-label="执行参数"
                      data-testid="model-picker-extras-dock"
                      className="model-picker-extras-dock shrink-0 overflow-y-auto overscroll-contain border-t border-border/80 bg-bg/75 px-3.5 py-3"
                    >
                      <ModelSelectorExtras layout="dock" {...sharedExtrasProps} />
                    </div>
                    <ModelPickerDoneBar onDone={() => onOpenChange(false)} className="bg-bg/85" />
                  </>
                )}
              </>
            )}
          </div>
        </Sheet>
        {confirmLongContextEl}
      </>
    )
  }

  if (hasExtras) {
    return (
      <>
        <DropdownMenuContent
          side={side}
          align={align}
          sideOffset={side === 'top' ? 8 : undefined}
          collisionPadding={16}
          data-testid="model-picker-two-col"
          className="model-picker-popover oc-surface-popover flex w-[min(536px,calc(100vw-24px))] flex-col overflow-hidden p-0"
        >
          <div className="flex min-h-0 flex-1 flex-row divide-x divide-border/80">
            <div
              data-testid="model-picker-list-col"
              className="flex min-h-[14rem] min-w-0 flex-[56_1_0%] flex-col"
            >
              <PickerLabel
                mode="menu"
                className="shrink-0 border-b border-border/70 px-2.5 py-1.5 text-caption font-semibold uppercase tracking-wider text-faint"
              >
                对话模型
              </PickerLabel>
              {desktopEnvBanner}
              {searchBar}
              {notes}
              <div
                ref={listContainerRef}
                data-testid="model-picker-list-scroll"
                className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-1.5"
              >
                {list}
              </div>
            </div>
            <div
              data-testid="model-picker-extras-col"
              className="flex min-h-[14rem] min-w-0 flex-[44_1_0%] flex-col bg-bg/45"
            >
              <ModelSelectorExtras layout="column" {...sharedExtrasProps} />
            </div>
          </div>
        </DropdownMenuContent>
        {confirmLongContextEl}
      </>
    )
  }

  return (
    <>
      <ModelPickerSingleColMenu
        side={side}
        align={align}
        desktopEnvBanner={desktopEnvBanner}
        searchBar={searchBar}
        notes={notes}
        list={list}
        listContainerRef={listContainerRef}
      />
      {confirmLongContextEl}
    </>
  )
}

function ModelPickerSingleColMenu({
  side,
  align,
  desktopEnvBanner,
  searchBar,
  notes,
  list,
  listContainerRef,
}: {
  side: 'top' | 'bottom'
  align: 'start' | 'center' | 'end'
  desktopEnvBanner: ReactNode
  searchBar: ReactNode
  notes: ReactNode
  list: ReactNode
  listContainerRef: RefObject<HTMLDivElement | null>
}) {
  return (
    <DropdownMenuContent
      side={side}
      align={align}
      sideOffset={side === 'top' ? 8 : undefined}
      collisionPadding={16}
      data-testid="model-picker-single-col"
      className="model-picker-popover oc-surface-popover flex w-[min(320px,calc(100vw-24px))] min-w-[15.5rem] flex-col overflow-hidden p-1.5"
    >
      <PickerLabel
        mode="menu"
        className="shrink-0 text-caption font-semibold uppercase tracking-wider text-faint"
      >
        对话模型
      </PickerLabel>
      {desktopEnvBanner}
      {searchBar}
      {notes}
      <div
        ref={listContainerRef}
        data-testid="model-picker-list-scroll"
        className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain"
      >
        {list}
      </div>
    </DropdownMenuContent>
  )
}
