import type { CollabMode } from '../lib/collaborationConfig'
import { parseModelDisplayMeta } from '../lib/modelDisplayMeta'
import type { PublicModel } from '../lib/types'
import { cn } from '../lib/utils'
import { CostMark } from './ModelSelectorExtras'
import { ModelFamilyIcon, type ModelFamilyKind } from './ui/ModelFamilyIcons'
import { SolarIcon } from './ui/SolarIcons'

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
