import { cursorFamilySupportsContextTier, cursorFamilySupportsFast } from '@openclaude/protocol/engineModels'
import { supportedServiceTiers } from '@openclaude/protocol/serviceTiers'
import { Search, X } from 'lucide-react'
import { type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import { isAntigravityModelForUi } from '../lib/chat/swarmDetect'
import type { CollabMode } from '../lib/collaborationConfig'
import {
  GROK_BUILD_MODEL_ID,
  type ModelPickerRow,
  contextFamilyHasLong,
} from '../lib/cursorModelPicker'
import { parseModelDisplayMeta } from '../lib/modelDisplayMeta'
import type { LockedPublicModel, PublicModel } from '../lib/types'
import { cn } from '../lib/utils'
import { CostMark } from './ModelSelectorExtras'
import { isDegraded, modelLabel } from './modelSelectorMeta'
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
} from './ui'
import { ModelFamilyIcon, type ModelFamilyKind, detectModelFamily } from './ui/ModelFamilyIcons'
import { SolarIcon } from './ui/SolarIcons'

export type PickerMode = 'menu' | 'sheet'

export function PickerItem({
  mode,
  disabled,
  onSelect,
  className,
  style,
  children,
  ...rest
}: {
  mode: PickerMode
  disabled?: boolean
  onSelect?: (event: { preventDefault: () => void }) => void
  className?: string
  style?: CSSProperties
  children: ReactNode
  title?: string
  'data-model-id'?: string
  'data-locked'?: string
  'data-cursor-family'?: string
  'data-context-family'?: string
  'data-grok-family'?: string
  'data-collapsed-group'?: string
  'aria-expanded'?: boolean
}) {
  if (mode === 'menu') {
    return (
      <DropdownMenuItem
        disabled={disabled}
        onSelect={onSelect}
        className={className}
        style={style}
        {...rest}
      >
        {children}
      </DropdownMenuItem>
    )
  }
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={() => onSelect?.({ preventDefault() {} })}
      style={style}
      className={cn(
        'flex min-h-11 w-full cursor-pointer select-none items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-body outline-none transition-colors',
        'hover:bg-hover focus-visible:bg-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring',
        'disabled:pointer-events-none disabled:opacity-50',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  )
}

export function PickerLabel({
  mode,
  className,
  children,
  ...rest
}: {
  mode: PickerMode
  className?: string
  children: ReactNode
  'data-recent-group'?: string
  'data-family-group'?: string
}) {
  if (mode === 'menu') {
    return (
      <DropdownMenuLabel className={className} {...rest}>
        {children}
      </DropdownMenuLabel>
    )
  }
  return (
    <div
      className={cn(
        'flex items-center justify-between gap-2 px-2.5 py-1.5 text-caption font-medium text-faint',
        className,
      )}
      {...rest}
    >
      {children}
    </div>
  )
}

export function PickerSeparator({ mode }: { mode: PickerMode }) {
  if (mode === 'menu') return <DropdownMenuSeparator />
  return <div role="separator" className="my-1.5 h-px bg-border/80" />
}

export function ModelPickerSheetHeader({
  selectedFamily,
  label,
  tierLabel,
  selectedId,
  selected,
  effectiveMultiplier,
  swarmMode,
  collabMode,
  swarmSupported,
}: {
  selectedFamily: ModelFamilyKind
  label: string
  tierLabel: string | null
  selectedId?: string
  selected?: PublicModel
  effectiveMultiplier: number
  swarmMode?: boolean
  collabMode?: CollabMode
  swarmSupported?: boolean
}) {
  const headerDisplay = parseModelDisplayMeta(label, selectedId, selectedFamily)
  return (
    <div className="model-picker-sheet-header flex shrink-0 items-center gap-3 border-b border-border/80 px-4 pb-3 pt-2 pr-12">
      <span
        aria-hidden
        data-testid="model-picker-sheet-icon"
        className="oc-icon-badge oc-icon-badge-accent oc-breathe-aura size-9 rounded-md"
      >
        <ModelFamilyIcon family={selectedFamily} size={18} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-title font-semibold tracking-tight text-fg">选择对话模型</p>
        <div
          className="mt-0.5 flex items-center gap-1.5 truncate text-meta text-muted"
          title={label}
          data-testid="model-picker-sheet-subtitle"
        >
          <span className="truncate">
            {headerDisplay.cleanName}
            {tierLabel ? ` · ${tierLabel}` : ''}
          </span>
          {headerDisplay.tags.map((tag) => (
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
              data-testid="model-picker-sheet-swarm-tag"
              className="model-picker-tag-accent inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-px text-micro font-medium leading-tight"
            >
              <SolarIcon name="swarm" size={11} tone="inherit" />
              <span>蜂群</span>
            </span>
          )}
          {collabMode === 'team' && (
            <span
              data-testid="model-picker-sheet-collab-tag"
              className="model-picker-tag-accent inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-px text-micro font-medium leading-tight"
            >
              <SolarIcon name="team" size={11} tone="inherit" />
              <span>圆桌</span>
            </span>
          )}
          {collabMode === 'advisor' && (
            <span
              data-testid="model-picker-sheet-collab-tag"
              className="model-picker-tag-info inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-px text-micro font-medium leading-tight"
            >
              <SolarIcon name="advisor" size={11} tone="inherit" />
              <span>顾问</span>
            </span>
          )}
          <CostMark model={selected} multiplier={effectiveMultiplier} />
        </div>
      </div>
    </div>
  )
}

export const MODEL_FAMILY_GROUP_LABELS: Record<ModelFamilyKind, string> = {
  claude: 'Claude',
  gemini: 'Gemini',
  gpt: 'GPT',
  orchestrator: 'Orchestrator',
  grok: 'Grok',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  qwen: 'Qwen',
  glm: 'GLM',
  minimax: 'MiniMax',
  default: '其他模型',
}

export function promoLabelOf(model: { promo_label?: unknown } | undefined): string | undefined {
  const value = model?.promo_label
  return typeof value === 'string' && value.trim() ? value : undefined
}

export function lockedPlainLabel(model: LockedPublicModel): string {
  return typeof model.display_name === 'string' && model.display_name.trim()
    ? model.display_name
    : model.id
}

export function isLockedRow(row: ModelPickerRow): boolean {
  return row.kind === 'locked-plain' || row.kind === 'locked-cursor-family'
}

export function isDegradedRow(row: ModelPickerRow): boolean {
  if (row.kind === 'plain') return isDegraded(row.model)
  if (row.kind === 'locked-plain' || row.kind === 'locked-cursor-family') return false
  return row.row.members.length > 0 && row.row.members.every(isDegraded)
}

const GROK_BUILD_FAMILY_KIND = `${GROK_BUILD_MODEL_ID}-family` as const

export function rowFamily(row: ModelPickerRow): ModelFamilyKind {
  if (row.kind === 'plain') return detectModelFamily(`${row.model.id} ${modelLabel(row.model)}`)
  if (row.kind === 'context-family') return detectModelFamily(`${row.row.family} ${row.row.label}`)
  if (row.kind === 'locked-plain') {
    return detectModelFamily(`${row.model.id} ${lockedPlainLabel(row.model)}`)
  }
  if (row.kind === GROK_BUILD_FAMILY_KIND) return 'grok'
  if (row.kind === 'locked-cursor-family') {
    return detectModelFamily(`${row.row.representative.id} ${row.row.label}`)
  }
  return detectModelFamily(`${row.row.family} ${row.row.label}`)
}

export function rowKey(row: ModelPickerRow): string {
  if (row.kind === 'plain') return `plain:${row.model.id}`
  if (row.kind === 'locked-plain') return `locked-plain:${row.model.id}`
  if (row.kind === 'locked-cursor-family') return `locked-cursor-family:${row.row.family}`
  return `${row.kind}:${row.row.family}`
}

export function groupUsableByFamily(rows: readonly ModelPickerRow[]) {
  const groups: Array<{ family: ModelFamilyKind; rows: ModelPickerRow[] }> = []
  const byFamily = new Map<ModelFamilyKind, ModelPickerRow[]>()
  for (const row of rows) {
    const family = rowFamily(row)
    let list = byFamily.get(family)
    if (!list) {
      list = []
      byFamily.set(family, list)
      groups.push({ family, rows: list })
    }
    list.push(row)
  }
  return groups
}

function appendModelSearchTokens(
  parts: string[],
  model: PublicModel | LockedPublicModel,
  family: ModelFamilyKind,
  models: readonly PublicModel[],
  isPlainUnlocked: boolean,
) {
  const rawLabel =
    typeof model.display_name === 'string' && model.display_name.trim()
      ? model.display_name
      : model.id
  const parsed = parseModelDisplayMeta(rawLabel, model.id, family)
  parts.push(model.id, rawLabel, parsed.cleanName)
  for (const tag of parsed.tags) {
    parts.push(tag.label)
    if (tag.label.toUpperCase() === '1M') parts.push('长上下文', '百万上下文')
  }
  const promo = promoLabelOf(model)
  if (promo) parts.push(promo)
  if (isPlainUnlocked) {
    const pub = model as PublicModel
    if (!isDegraded(pub) && isAntigravityModelForUi(pub.id, models as PublicModel[])) {
      parts.push('蜂群', 'swarm')
    }
    if (
      (typeof pub.context_window === 'number' && pub.context_window >= 500_000) ||
      pub.id.endsWith('-1m')
    ) {
      parts.push('长上下文', '1m', '百万上下文')
    }
    if (pub.supports_vision === true) {
      parts.push('视觉', '多模态', '图片', 'vision')
    }
    if (supportedServiceTiers(pub.id).length > 0) {
      parts.push('fast', '极速', '加速')
    }
  }
}

export function matchesModelPickerRow(
  row: ModelPickerRow,
  rawQuery: string,
  models: readonly PublicModel[],
): boolean {
  const normalized = rawQuery.trim().toLowerCase()
  if (!normalized) return true
  const tokens = normalized.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true

  const family = rowFamily(row)
  const parts: string[] = [family, MODEL_FAMILY_GROUP_LABELS[family]]

  if (row.kind === 'plain') {
    appendModelSearchTokens(parts, row.model, family, models, true)
  } else if (row.kind === 'locked-plain') {
    appendModelSearchTokens(parts, row.model, family, models, false)
    parts.push('锁定', '升级')
  } else if (row.kind === 'locked-cursor-family') {
    parts.push(row.row.family, row.row.label, '锁定', '升级')
    appendModelSearchTokens(parts, row.row.representative, family, models, false)
  } else {
    parts.push(row.row.family, row.row.label)
    if (row.kind === 'context-family' && contextFamilyHasLong(row.row.members, row.row.spec)) {
      parts.push('长上下文', '1m', '百万上下文')
    }
    if (row.kind === 'cursor-family') {
      if (cursorFamilySupportsContextTier(row.row.family)) {
        parts.push('长上下文', '1m', '300k')
      }
      if (row.row.family !== 'auto' && cursorFamilySupportsFast(row.row.family)) {
        parts.push('fast', '加速')
      }
    }
    if (row.kind === GROK_BUILD_FAMILY_KIND) {
      parts.push('fast', '加速')
    }
    for (const member of row.row.members) {
      appendModelSearchTokens(parts, member, family, models, true)
    }
  }

  const haystack = parts.join(' ').toLowerCase()
  return tokens.every((token) => haystack.includes(token))
}

export function ModelPickerSearchBox({
  value,
  onChange,
  listContainerRef,
  className,
}: {
  value: string
  onChange: (next: string) => void
  listContainerRef?: RefObject<HTMLElement | null>
  className?: string
}) {
  const findFirstEnabledModelItem = (): HTMLElement | null => {
    const root = listContainerRef?.current
    if (!root) return null
    const candidates = root.querySelectorAll<HTMLElement>('[role="menuitem"][data-model-id]')
    for (const el of candidates) {
      if (el.getAttribute('aria-disabled') === 'true' || (el as HTMLButtonElement).disabled) continue
      return el
    }
    return null
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      // Allow Radix DropdownMenu / Sheet to handle Escape and close the picker cleanly.
      return
    }
    if (e.key === 'ArrowDown') {
      const first = findFirstEnabledModelItem()
      if (first) {
        e.preventDefault()
        e.stopPropagation()
        first.focus()
      }
      return
    }
    if (e.key === 'Enter') {
      const first = findFirstEnabledModelItem()
      if (first) {
        e.preventDefault()
        e.stopPropagation()
        first.click()
      }
      return
    }
    // Prevent Radix DropdownMenu typeahead from stealing printable characters or spacebar.
    e.stopPropagation()
  }

  return (
    <div className={cn('shrink-0 px-2 py-1.5', className)}>
      <div className="relative flex items-center">
        <Search
          size={13.5}
          strokeWidth={1.85}
          aria-hidden="true"
          className="pointer-events-none absolute left-2.5 text-faint"
        />
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={handleKeyDown}
          aria-label="搜索模型"
          data-testid="model-picker-search-input"
          placeholder="搜索模型、家族或能力（如 蜂群、长上下文）…"
          autoComplete="off"
          spellCheck={false}
          className="h-8 w-full rounded-md border border-border/75 bg-bg/70 pl-8 pr-7 text-caption text-fg placeholder:text-faint outline-none transition-colors focus:border-accent/60 focus:bg-surface focus:ring-1 focus:ring-ring [@media(hover:none)]:min-h-10 [@media(hover:none)]:text-meta"
        />
        {value.length > 0 && (
          <button
            type="button"
            aria-label="清空搜索"
            data-testid="model-picker-search-clear"
            onClick={() => onChange('')}
            className="absolute right-1.5 inline-flex size-5 items-center justify-center rounded text-faint outline-none transition-colors hover:bg-hover hover:text-fg focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:size-7"
          >
            <X size={13} strokeWidth={2} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  )
}

export function ModelPickerSearchEmpty({ onClear }: { onClear: () => void }) {
  return (
    <div
      data-testid="model-picker-search-empty"
      className="flex flex-col items-center justify-center gap-1.5 px-3 py-6 text-center"
    >
      <p className="text-meta text-muted">未找到匹配的模型</p>
      <button
        type="button"
        onClick={onClear}
        className="text-caption font-medium text-accent hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        清空搜索条件
      </button>
    </div>
  )
}

export function ModelPickerDoneBar({
  onDone,
  className,
}: {
  onDone: () => void
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex shrink-0 items-center justify-end border-t border-border/70 px-3.5 py-2',
        className,
      )}
    >
      <button
        type="button"
        data-testid="model-picker-done"
        onClick={onDone}
        className="oc-btn-tactile oc-spring-press inline-flex min-h-8 items-center justify-center rounded-md bg-accent px-3.5 py-1 text-caption font-semibold text-white shadow-xs outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-ring [@media(hover:none)]:min-h-10"
      >
        完成
      </button>
    </div>
  )
}
