import { Library, Workflow } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AuthEpochStaleError } from '../../lib/api'
import { useDeveloperMode } from '../../lib/developerMode'
import {
  type BoardAgent,
  type PipelineTemplate,
  TICKET_TYPE_LABEL,
  type TicketType,
  taskboardApi,
  taskboardErrorMessage,
} from '../../lib/taskboard'
import type { AuthSession } from '../../lib/types'
import {
  Badge,
  Button,
  Card,
  EmptyState,
  IconButton,
  ListSkeleton,
  Switch,
  useConfirm,
  useToast,
} from '../ui'
import { PanelSheet } from './PanelSheet'
import { StageAgentSelect } from './StageAgentSelect'

function typeLabel(type: TicketType | null): string {
  return type ? TICKET_TYPE_LABEL[type] : '通用'
}

function TemplateCard({
  template: t,
  developerMode,
  projectId,
  executionAgentId,
  busyId,
  onApply,
  onRemove,
}: {
  template: PipelineTemplate
  developerMode: boolean
  projectId: string | null
  executionAgentId: string
  busyId: string | null
  onApply: (t: PipelineTemplate) => void
  onRemove: (t: PipelineTemplate) => void
}) {
  const builtin = t.source === 'builtin'
  return (
    <Card
      padding="sm"
      className="oc-surface-card-hover flex flex-col gap-2.5"
      data-testid={`template-card-${t.id}`}
      data-source={t.source}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={`size-7 rounded-lg ${
            builtin ? 'oc-icon-badge oc-icon-badge-info' : 'oc-icon-badge oc-icon-badge-accent'
          }`}
          aria-hidden
        >
          <Workflow size={14} />
        </span>
        <h3 className="min-w-0 flex-1 truncate text-body font-semibold text-fg">{t.name}</h3>
        <Badge size="sm" tone={builtin ? 'info' : 'accent'}>
          {builtin ? '内置' : '自定义'}
        </Badge>
        {developerMode && (
          <Badge size="sm" tone="neutral">
            {typeLabel(t.ticketType)}
          </Badge>
        )}
      </div>
      <p className="oc-surface-recessed rounded-lg px-2.5 py-1.5 text-caption leading-relaxed text-muted">
        {t.stages.length} 个阶段
        {t.stages.length ? `：${t.stages.map((s) => s.name).join(' → ')}` : ''}
      </p>
      <div className="flex flex-wrap items-center gap-1.5 border-t border-border/60 pt-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          data-testid={`template-apply-${t.id}`}
          disabled={!projectId || (builtin && !executionAgentId)}
          loading={busyId === t.id}
          onClick={() => onApply(t)}
        >
          套用到当前项目
        </Button>
        {builtin ? (
          <span className="ml-auto text-caption text-faint">不可删除</span>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="danger"
            className="ml-auto"
            data-testid={`template-delete-${t.id}`}
            loading={busyId === t.id}
            onClick={() => onRemove(t)}
          >
            删除
          </Button>
        )}
      </div>
    </Card>
  )
}

function TemplateCardList({
  items,
  developerMode,
  projectId,
  executionAgentId,
  busyId,
  onApply,
  onRemove,
}: {
  items: PipelineTemplate[]
  developerMode: boolean
  projectId: string | null
  executionAgentId: string
  busyId: string | null
  onApply: (t: PipelineTemplate) => void
  onRemove: (t: PipelineTemplate) => void
}) {
  const renderCard = (t: PipelineTemplate) => (
    <TemplateCard
      key={t.id}
      template={t}
      developerMode={developerMode}
      projectId={projectId}
      executionAgentId={executionAgentId}
      busyId={busyId}
      onApply={onApply}
      onRemove={onRemove}
    />
  )

  if (developerMode) {
    return <>{items.map(renderCard)}</>
  }

  const primary = items.filter(
    (t) => t.source === 'custom' || t.ticketType === 'feature' || t.ticketType == null,
  )
  const otherBuiltin = items.filter(
    (t) => t.source === 'builtin' && t.ticketType !== 'feature' && t.ticketType != null,
  )
  if (primary.length === 0) {
    return <>{items.map(renderCard)}</>
  }
  return (
    <>
      {primary.map(renderCard)}
      {otherBuiltin.length > 0 && (
        <details
          data-testid="template-other-types-details"
          className="oc-surface-recessed rounded-xl px-3.5 py-2.5"
        >
          <summary className="cursor-pointer select-none text-caption font-medium text-muted">
            其他研发类型模板（仅开发者模式新建任务时生效，共 {otherBuiltin.length} 个）
          </summary>
          <div className="mt-3 flex flex-col gap-2.5">{otherBuiltin.map(renderCard)}</div>
        </details>
      )}
    </>
  )
}

export function TemplateLibrary({
  auth,
  agents,
  projectId,
  onChanged,
  compact = false,
  open: openProp,
  onOpenChange,
  hideTrigger = false,
}: {
  auth: AuthSession
  agents?: readonly BoardAgent[]
  projectId: string | null
  onChanged?: () => void
  compact?: boolean
  /** 受控打开(TaskboardView 的移动端「配置」菜单 / 看板空态从外部打开)。不传则自管。 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** 由外部提供入口时隐藏自带按钮。 */
  hideTrigger?: boolean
}) {
  const toast = useToast()
  const [developerMode] = useDeveloperMode()
  const [confirm, confirmEl] = useConfirm()
  const [openState, setOpenState] = useState(false)
  const open = openProp ?? openState
  const setOpen = (next: boolean) => {
    setOpenState(next)
    onOpenChange?.(next)
  }
  const [loading, setLoading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [items, setItems] = useState<PipelineTemplate[] | null>(null)
  const [executionAgentId, setExecutionAgentId] = useState('')
  const selectionOwner = useRef({ projectId, open, auth })
  if (selectionOwner.current.projectId !== projectId || selectionOwner.current.open !== open || selectionOwner.current.auth !== auth) {
    selectionOwner.current = { projectId, open, auth }
    if (executionAgentId) setExecutionAgentId('')
  }
  const [asDefault, setAsDefault] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const list = await taskboardApi.listTemplates(auth)
      setItems(list)
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      setError(taskboardErrorMessage(e, '加载模板失败'))
    } finally {
      setLoading(false)
    }
  }, [auth])

  useEffect(() => {
    if (!open) return
    void reload()
  }, [open, reload])

  const apply = async (template: PipelineTemplate) => {
    if (!projectId) {
      toast('请先选择项目', 'error')
      return
    }
    if (template.source === 'builtin' && !executionAgentId) {
      toast('请选择新增 AI 阶段的执行助手', 'error')
      return
    }
    setBusyId(template.id)
    try {
      const out = await taskboardApi.applyTemplate(auth, template.id, {
        projectId,
        asDefault,
        ...(template.source === 'builtin' ? { executionAgentId } : {}),
      })
      if (out.createdPipelines === 0 && out.skippedPipelines > 0) {
        toast(`「${template.name}」已存在于当前项目中，无需重复套用`, 'success')
      } else {
        toast(
          `已套用「${template.name}」：新建 ${out.createdPipelines} 条流程、${out.createdStages} 个阶段`,
          'success',
        )
      }
      onChanged?.()
      await reload()
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      toast(taskboardErrorMessage(e, '套用模板失败'), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (template: PipelineTemplate) => {
    if (template.source === 'builtin') {
      toast('内置模板不能删除', 'error')
      return
    }
    const ok = await confirm({
      title: `删除模板「${template.name}」？`,
      body: '只删模板，已经套用到项目里的流水线不会被删。',
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    setBusyId(template.id)
    try {
      await taskboardApi.deleteTemplate(auth, template.id)
      toast('已删除自定义模板', 'success')
      await reload()
    } catch (e) {
      if (e instanceof AuthEpochStaleError) return
      toast(taskboardErrorMessage(e, '删除模板失败'), 'error')
    } finally {
      setBusyId(null)
    }
  }

  return (
    <>
      {hideTrigger ? null : compact ? (
        <IconButton
          type="button"
          shape="square"
          data-testid="template-library-open"
          aria-label="流水线模板"
          title="流水线模板"
          onClick={() => setOpen(true)}
        >
          <Library size={16} />
        </IconButton>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="template-library-open"
          onClick={() => setOpen(true)}
        >
          <Library size={14} />
          流水线模板
        </Button>
      )}
      <PanelSheet
        open={open}
        onOpenChange={setOpen}
        title="流程模板库"
        hint={
          developerMode
            ? '内置模板与新建项目时的默认流程相同，不能删除。自定义模板可从现有流程另存。'
            : '选择适合当前项目的流程模板一键套用。自定义模板可从现有流程另存。'
        }
        testId="template-library"
      >
        <>
          <div className="oc-surface-card flex items-center justify-between gap-3 rounded-xl px-3.5 py-2.5">
            <span className="text-meta font-medium text-fg">
              {developerMode ? '套用时设为该类型默认流程' : '套用时设为项目默认流程'}
            </span>
            <Switch
              aria-label="套用时设为默认"
              checked={asDefault}
              onCheckedChange={setAsDefault}
            />
          </div>
          <StageAgentSelect auth={auth} agents={agents} value={executionAgentId} onValueChange={setExecutionAgentId} />
          {loading && !items ? (
            <ListSkeleton rows={4} variant="row" />
          ) : error ? (
            <EmptyState
              icon={Library}
              title="模板加载失败"
              hint={error}
              action={
                <Button type="button" variant="secondary" onClick={() => void reload()}>
                  重试
                </Button>
              }
            />
          ) : !items || items.length === 0 ? (
            <EmptyState icon={Library} title="还没有模板" hint="内置模板应始终可见，请重试加载。" />
          ) : (
            <TemplateCardList
              items={items}
              developerMode={developerMode}
              projectId={projectId}
              executionAgentId={executionAgentId}
              busyId={busyId}
              onApply={(t) => void apply(t)}
              onRemove={(t) => void remove(t)}
            />
          )}
        </>
      </PanelSheet>
      {confirmEl}
    </>
  )
}
