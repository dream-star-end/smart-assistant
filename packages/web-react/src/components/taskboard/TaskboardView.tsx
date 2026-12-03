import {
  ArrowRightLeft,
  FolderCog,
  FolderKanban,
  FolderPlus,
  Kanban,
  Library,
  List,
  MoreHorizontal,
  Plus,
  Settings,
  Workflow,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import type { BoardViewParam } from '../../hooks/useAppRoute'
import { useMdViewport } from '../../hooks/useMdViewport'
import { AuthEpochStaleError } from '../../lib/api'
import {
  type Project,
  TICKET_TYPES,
  TICKET_TYPE_LABEL,
  type Ticket,
  type TicketType,
  boardErrorWhy,
  readLastProjectId,
  taskboardApi,
  taskboardErrorMessage,
  writeLastProjectId,
} from '../../lib/taskboard'
import type { AuthSession } from '../../lib/types'
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  Field,
  IconButton,
  Input,
  ListSkeleton,
  SegmentedControl,
  Select,
  Sheet,
  Tabs,
  useConfirm,
  usePrompt,
  useToast,
} from '../ui'
import { BoardColumns } from './BoardColumns'
import { BoardSettingsPanel } from './BoardSettingsPanel'
import { CostStatsView } from './CostStatsView'
import { ProjectSettings } from "./ProjectSettings";
import { WorkspaceShellHeader } from "../ui/WorkspaceShellHeader";
import { StageSettings } from './StageSettings'
import { TemplateLibrary } from './TemplateLibrary'
import { TicketDrawer } from './TicketDrawer'
import { TicketListView } from './TicketListView'
import { WeeklyReportView } from './WeeklyReportView'
import {
  dropIdForMove,
  formatBlockersMessage,
  formatConfirmSkipMessage,
  formatMoveSuccess,
  formatNoIntentMessage,
  formatRunningRunMessage,
  moveOptionLabel,
} from './ticketMove'
import { useTaskboard } from './useTaskboard'

type ProjectPanelMode = 'create' | 'edit' | null

export function TaskboardView({
  auth,
  view,
  ticketId,
  ticketType: ticketTypeFromUrl = null,
  onViewChange,
  onOpenTicket,
  onTicketTypeChange,
  onOpenMobileNav,
  onOpenSession,
  sessionIds = [],
  sidebarCollapsed,
  onExpandSidebar,
  onOpenProjectSettings,
  sessionUnreadCount,
  updateAvailable,
  onReloadForUpdate,
}: {
  auth: AuthSession
  view: BoardViewParam
  ticketId: string | null
  ticketType?: TicketType | null
  onViewChange: (view: BoardViewParam) => void
  onOpenTicket: (identifier: string | null) => void
  onTicketTypeChange?: (type: TicketType | null) => void
  onOpenMobileNav: () => void
  onOpenSession?: (sessionId: string) => void
  sessionIds?: readonly string[]
  sidebarCollapsed?: boolean
  onExpandSidebar?: () => void
  /** @deprecated OCV5-1001 任务面板改为局部活跃项目状态，不再跳转到聊天项目设置，保留可选类型兼容旧调用方。 */
  onOpenProjectSettings?: (projectId: string) => void
  sessionUnreadCount?: number
  updateAvailable?: boolean
  onReloadForUpdate?: () => void
}) {
  void onOpenProjectSettings
  const [bootstrapProjects, setBootstrapProjects] = useState<Project[] | null>(null)
  const [bootstrapReady, setBootstrapReady] = useState(false)
  const [bootstrapError, setBootstrapError] = useState<string | null>(null)
  const [bootstrapReloadTick, setBootstrapReloadTick] = useState(0)
  const [activeBoardProjectId, setActiveBoardProjectId] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    setBootstrapReady(false)
    setBootstrapError(null)
    taskboardApi
      .listProjects(auth)
      .then((list) => {
        if (!alive) return
        const active = list.filter((p) => !p.archivedAt)
        const saved = readLastProjectId()
        const picked =
          (saved && active.some((p) => p.id === saved) ? saved : null) ??
          active[0]?.id ??
          null
        setBootstrapProjects(list)
        setActiveBoardProjectId(picked)
        setBootstrapReady(true)
      })
      .catch((e) => {
        if (!alive || e instanceof AuthEpochStaleError) return
        setBootstrapError(taskboardErrorMessage(e, '加载任务面板失败'))
        setBootstrapReady(true)
      })
    return () => {
      alive = false
    }
  }, [auth, bootstrapReloadTick])

  // 局部活跃看板项目单线加载：不再读写全局 useProjectScope，绝不污染侧栏搜索或其他页面。
  const board = useTaskboard(
    auth,
    bootstrapReady && !bootstrapError,
    ticketTypeFromUrl,
    activeBoardProjectId,
  )
  const allProjects = board.projects ?? bootstrapProjects ?? []
  const activeProjects = useMemo(
    () => allProjects.filter((p) => !p.archivedAt),
    [allProjects],
  )

  useEffect(() => {
    if (!bootstrapReady || bootstrapError) return
    if (activeBoardProjectId && activeProjects.some((p) => p.id === activeBoardProjectId)) return
    const nextId = activeProjects[0]?.id ?? null
    if (nextId !== activeBoardProjectId) {
      setActiveBoardProjectId(nextId)
      if (nextId) writeLastProjectId(nextId)
    }
  }, [activeBoardProjectId, activeProjects, bootstrapError, bootstrapReady])
  const toast = useToast()
  const [confirm, confirmEl] = useConfirm()
  const [promptText, promptEl] = usePrompt()
  const desktop = useMdViewport()
  const [creating, setCreating] = useState(false)
  const [draftTitle, setDraftTitle] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [draftType, setDraftType] = useState<TicketType>('bug')
  const [draftReady, setDraftReady] = useState(false)
  const [reviseOpen, setReviseOpen] = useState(false)
  const [lastTaskView, setLastTaskView] = useState<'board' | 'list'>(
    view === 'list' ? 'list' : 'board',
  )
  // 四个配置面板统一收进右上角 ⋯ 更多菜单受控打开（桌面与移动端一致），
  // 看板空态里的「配置流水线 / 套用模板 / 新建项目」也从这里进。
  const [projectMode, setProjectMode] = useState<ProjectPanelMode>(null);
  const [stageSettingsOpen, setStageSettingsOpen] = useState(false)
  const [templatesOpen, setTemplatesOpen] = useState(false)
  const [guardrailsOpen, setGuardrailsOpen] = useState(false)
  // 只让被点的那个按钮转圈,其余禁用(审计 T-19)。
  const [pendingAction, setPendingAction] = useState<{ ticketId: string; testId: string } | null>(
    null,
  )
  // 深链打开的单不在当前已加载列表里时,详情由抽屉自己拉;这里留一份只读副本算操作按钮(审计 T-30)。
  const [detailTicket, setDetailTicket] = useState<Ticket | null>(null)

  useEffect(() => {
    if (view === 'board' || view === 'list') setLastTaskView(view)
  }, [view])

  useEffect(() => {
    if (pendingAction && !board.pending.includes(pendingAction.ticketId)) setPendingAction(null)
  }, [board.pending, pendingAction])

  const selected = useMemo(() => {
    if (!ticketId) return null
    const match = (t: Ticket) => t.identifier === ticketId || t.id === ticketId
    const fromList = board.tickets?.find(match)
    if (fromList) return fromList
    const fromBacklogTab = board.backlogTickets?.find(match)
    if (fromBacklogTab) return fromBacklogTab
    const fromBacklog = board.board?.backlog?.tickets?.find(match)
    if (fromBacklog) return fromBacklog
    return (board.board?.columns ?? []).flatMap((c) => c.tickets ?? []).find(match) ?? null
  }, [board.backlogTickets, board.board, board.tickets, ticketId])

  const ownedDetail = detailTicket && ticketId &&
    (detailTicket.identifier === ticketId || detailTicket.id === ticketId) ? detailTicket : null
  const actionTicket = ownedDetail && (!selected || ownedDetail.version > selected.version)
    ? ownedDetail : selected

  // 从「待拍板」或 URL 深链直达具体任务单时，若当前局部活跃项目不是该单所属项目，
  // 详情到达后自动切到该任务单所属局部看板项目（每张单仅自动对齐一次，不写全局 scope）。
  const autoScopedTicketRef = useRef<string | null>(null)
  useEffect(() => {
    if (!ticketId) {
      autoScopedTicketRef.current = null
      return
    }
    if (!ownedDetail?.projectId || autoScopedTicketRef.current === ticketId) return
    if (activeBoardProjectId === ownedDetail.projectId) {
      autoScopedTicketRef.current = ticketId
      return
    }
    if (activeProjects.some((p) => p.id === ownedDetail.projectId)) {
      autoScopedTicketRef.current = ticketId
      setActiveBoardProjectId(ownedDetail.projectId)
      writeLastProjectId(ownedDetail.projectId)
    }
  }, [ticketId, ownedDetail?.projectId, activeBoardProjectId, activeProjects])

  const openTicket = (ticket: Ticket) => onOpenTicket(ticket.identifier)

  const currentProject = board.projects?.find((p) => p.id === board.projectId) ?? null

  const stageNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const col of board.board?.columns ?? []) map.set(col.stage.id, col.stage.name)
    return map
  }, [board.board])

  const askReason = async (title: string, confirmText: string, body?: string) => {
    const reason = await promptText({
      title,
      body,
      confirmText,
      placeholder: '请填写理由',
      maxLength: 500,
    })
    return reason
  }

  const runMove = async (
    ticket: Ticket,
    toStageId: string | null,
    extras: { reason?: string; confirmSkippedStages?: boolean; cancelRunningRun?: boolean } = {},
  ) => {
    const outcome = await board.moveTicket(ticket, { toStageId, ...extras })
    if (outcome.ok) {
      const destName =
        outcome.result.move.toStageId === null
          ? null
          : stageNameById.get(outcome.result.move.toStageId)
      toast(formatMoveSuccess(outcome.result.move, destName), 'success')
      return true
    }
    const code = outcome.code
    const detail = outcome.detail ?? {}
    if (code === 'confirm_required') {
      const skippedStages = Array.isArray(detail.skippedStages)
        ? (detail.skippedStages as Array<{ name: string }>)
        : []
      const abandonedStage =
        detail.abandonedStage && typeof detail.abandonedStage === 'object'
          ? (detail.abandonedStage as { name: string })
          : null
      const copy = formatConfirmSkipMessage({ skippedStages, abandonedStage })
      const ok = await confirm({
        title: copy.title,
        body: copy.body,
        confirmText: '确认移动',
        cancelText: '先不移动',
      })
      if (ok) {
        return runMove(ticket, toStageId, { ...extras, confirmSkippedStages: true })
      }
      return false
    }
    if (code === 'reason_required') {
      const reason = await askReason(
        `打回 ${ticket.identifier}？`,
        '打回',
        '这条理由会作为评论交给目标站的智能体。',
      )
      if (reason) return runMove(ticket, toStageId, { ...extras, reason })
      return false
    }
    if (code === 'running_run_active') {
      const runId = typeof detail.runId === 'string' ? detail.runId : null
      const ok = await confirm({
        title: '单据正在执行',
        body: formatRunningRunMessage(runId),
        confirmText: '停止本次执行',
        cancelText: '先不移动',
        danger: true,
      })
      if (ok) return runMove(ticket, toStageId, { ...extras, cancelRunningRun: true })
      return false
    }
    if (code === 'stop_pending') {
      toast('已请求停止，收尾完成后请再次移动任务。', 'success')
      void board.refresh()
      return false
    }
    if (code === 'run_control_unavailable' || code === 'run_changed') {
      toast(outcome.error instanceof Error ? outcome.error.message : '执行状态已变化，请稍后重试', 'error')
      return false
    }
    if (code === 'version_conflict') {
      // 与 useTaskboard / TicketDrawer 同一句(moveTicket 已经触发对账,不用让人再手动刷新)。
      toast(taskboardErrorMessage(outcome.error, '单据已被其他人更新，已刷新最新内容'), 'error')
      return false
    }
    if (code === 'blocked_dependency') {
      const blockers = Array.isArray(detail.blockers)
        ? (detail.blockers as Array<{ identifier?: string; title?: string }>)
        : []
      toast(formatBlockersMessage(blockers), 'error')
      return false
    }
    if (code === 'stage_pipeline_mismatch' || code === 'no_interpretable_intent') {
      toast(formatNoIntentMessage(boardErrorWhy(outcome.error) ?? (detail.why as string)), 'error')
      return false
    }
    if (code === 'forbidden') {
      toast('当前身份无权执行此操作', 'error')
      return false
    }
    toast(outcome.error instanceof Error ? outcome.error.message : '移动单据失败', 'error')
    return false
  }

  type ActionTone = 'secondary' | 'danger' | 'ghost'
  type TicketAction = {
    label: string
    testId: string
    onClick: () => void
    variant: ActionTone
    kind: 'primary' | 'secondary' | 'destructive'
  }

  // 按钮文案就是动作本身:「取消单据」「标记受阻」,不再与「关闭 / 放弃编辑」的「取消」同词(审计 T-07)。
  const collectActions = (ticket: Ticket): TicketAction[] => {
    const items: TicketAction[] = []
    if (ticket.status === 'backlog') {
      items.push({
        label: '批准',
        testId: 'ticket-approve',
        onClick: () => void board.runAction(ticket, { kind: 'approve' }),
        variant: 'secondary',
        kind: 'primary',
      })
    }
    if (ticket.status === 'waiting_human') {
      items.push(
        {
          label: '通过',
          testId: 'inbox-approve',
          onClick: () => void board.runAction(ticket, { kind: 'approve' }),
          variant: 'secondary',
          kind: 'primary',
        },
        {
          label: '打回',
          testId: 'inbox-reject',
          onClick: () => {
            void (async () => {
              const reason = await askReason(`打回 ${ticket.identifier}？`, '打回')
              if (reason) void board.runAction(ticket, { kind: 'reject', reason })
            })()
          },
          variant: 'danger',
          kind: 'destructive',
        },
        {
          label: '改需求',
          testId: 'inbox-revise',
          onClick: () => {
            setReviseOpen(true)
            onOpenTicket(ticket.identifier)
          },
          variant: 'ghost',
          kind: 'secondary',
        },
      )
    }
    if (ticket.status !== 'done' && ticket.status !== 'canceled' && ticket.status !== 'blocked') {
      items.push({
        label: '标记受阻',
        testId: 'ticket-block',
        onClick: () => {
          void (async () => {
            const reason = await askReason(`将 ${ticket.identifier} 标为受阻？`, '标记受阻')
            if (reason) void board.runAction(ticket, { kind: 'block', reason })
          })()
        },
        variant: 'ghost',
        kind: 'secondary',
      })
    }
    if (ticket.status !== 'done' && ticket.status !== 'canceled') {
      items.push(
        {
          label: '完成',
          testId: 'ticket-done',
          onClick: () => {
            void (async () => {
              const ok = await confirm({
                title: `完成 ${ticket.identifier}？`,
                body: '完成后不再参与自动调度。',
                confirmText: '标记完成',
                cancelText: '返回',
              })
              if (ok) void board.runAction(ticket, { kind: 'done' })
            })()
          },
          variant: 'secondary',
          kind: 'secondary',
        },
        {
          label: '取消单据',
          testId: 'ticket-cancel',
          onClick: () => {
            void (async () => {
              const ok = await confirm({
                title: `取消单据 ${ticket.identifier}？`,
                body: '取消后单据进入终态，不再参与自动调度，也不能再改动。',
                confirmText: '取消单据',
                cancelText: '返回',
                danger: true,
              })
              if (ok) void board.runAction(ticket, { kind: 'cancel' })
            })()
          },
          variant: 'danger',
          kind: 'destructive',
        },
      )
    }
    return items
  }

  const renderActions = (ticket: Ticket, layout: 'board' | 'full' | 'drawer' = 'full') => {
    const busy = board.isPending(ticket.id)
    const items = collectActions(ticket).filter((action) => layout !== 'drawer' || action.testId !== 'inbox-revise')
    const moves = ticket.allowedMoves ?? []
    const isPendingOne = (testId: string) =>
      busy && pendingAction?.ticketId === ticket.id && pendingAction.testId === testId
    const btn = (action: TicketAction) => (
      <Button
        key={action.testId}
        type="button"
        size="sm"
        variant={action.variant}
        loading={isPendingOne(action.testId)}
        disabled={busy && !isPendingOne(action.testId)}
        data-testid={action.testId}
        aria-label={action.label}
        onClick={() => {
          setPendingAction({ ticketId: ticket.id, testId: action.testId })
          action.onClick()
        }}
      >
        {action.label}
      </Button>
    )
    const MOVE_MENU_ID = 'ticket-move-menu'
    const startMove = (toStageId: string | null) => {
      setPendingAction({ ticketId: ticket.id, testId: MOVE_MENU_ID })
      void runMove(ticket, toStageId)
    }
    const moveMenu = (trigger: ReactNode) =>
      moves.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            <DropdownMenuLabel>移动到…</DropdownMenuLabel>
            {moves.map((m) => (
              <DropdownMenuItem
                key={`${m.action}:${dropIdForMove(m.toStageId)}`}
                data-testid="ticket-move-option"
                disabled={busy}
                onSelect={() => startMove(m.toStageId)}
              >
                {moveOptionLabel(m, stageNameById)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null
    if (layout === 'full') {
      // 详情抽屉:所有动作平铺成带文字的按钮(移动端也一样,不再折叠成一个无标签的「···」,审计 T-06);
      // 「移动到…」单独做成带文字的按钮。
      if (!items.length && !moves.length) return null
      return (
        <div className="flex flex-wrap gap-1" data-testid="ticket-actions-full">
          {items.map(btn)}
          {moveMenu(
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid={MOVE_MENU_ID}
              loading={isPendingOne(MOVE_MENU_ID)}
              disabled={busy && !isPendingOne(MOVE_MENU_ID)}
            >
              <ArrowRightLeft size={14} />
              移动到…
            </Button>,
          )}
        </div>
      )
    }
    const primary = items.find((a) => a.kind === 'primary')
    const menuItems = items.filter((a) => a !== primary)
    const showMenu = menuItems.length > 0 || moves.length > 0
    if (!primary && !showMenu) return null
    return (
      <div className="flex shrink-0 items-center gap-0.5">
        {primary ? btn(primary) : null}
        {showMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton
                type="button"
                size="sm"
                shape="square"
                variant="ghost"
                aria-label={layout === 'drawer' ? '更多任务操作' : '更多操作'}
                data-testid="ticket-more-actions"
                aria-busy={busy || undefined}
                disabled={busy}
              >
                <MoreHorizontal size={14} />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
              {moves.length > 0 && (
                <>
                  <DropdownMenuLabel>移动到…</DropdownMenuLabel>
                  {moves.map((m) => (
                    <DropdownMenuItem
                      key={`${m.action}:${dropIdForMove(m.toStageId)}`}
                      data-testid="ticket-move-option"
                      disabled={busy}
                      onSelect={() => startMove(m.toStageId)}
                    >
                      {moveOptionLabel(m, stageNameById)}
                    </DropdownMenuItem>
                  ))}
                  {menuItems.length > 0 && <DropdownMenuSeparator />}
                </>
              )}
              {menuItems.map((action) => (
                <DropdownMenuItem
                  key={action.testId}
                  data-testid={action.testId}
                  destructive={action.variant === 'danger'}
                  disabled={busy}
                  onSelect={() => {
                    setPendingAction({ ticketId: ticket.id, testId: action.testId })
                    action.onClick()
                  }}
                >
                  {action.label}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    )
  }

  const submitCreate = async () => {
    if (board.createBusy) return
    const title = draftTitle.trim()
    if (!title) {
      toast('请填写标题', 'error')
      return
    }
    if (!board.projectId) {
      toast('请先选择项目', 'error')
      return
    }
    const created = await board.createTicket({
      projectId: board.projectId,
      type: draftType,
      title,
      body: draftBody.trim() || undefined,
      source: 'manual',
      ...(draftReady ? { status: 'ready' as const } : {}),
    })
    if (created) {
      setDraftTitle('')
      setDraftBody('')
      setDraftReady(false)
      setCreating(false)
      onOpenTicket(created.identifier)
    }
  }

  const switchTicketType = (type: TicketType) => {
    void board.selectTicketType(type)
    onTicketTypeChange?.(type)
  }

  const shownType = board.board?.ticketType || board.ticketType || ''
  // 旧的 inbox / backlog 深链早已被 useAppRoute 归一到列表,这里同样只认 board / list(审计 T-20)。
  const taskView = view === 'board' || view === 'list' || view === 'inbox' || view === 'backlog'
  const effectiveTaskView: 'board' | 'list' = view === 'board' ? 'board' : 'list'
  const sectionView = taskView ? 'tasks' : view

  const switchSection = (next: string) => {
    onViewChange(next === 'tasks' ? lastTaskView : (next as BoardViewParam))
  }

  const toggleTaskView = () => {
    onViewChange(effectiveTaskView === 'board' ? 'list' : 'board')
  }

  const openCreate = () => {
    if (!board.projectId) {
      toast('请先选择项目', 'error')
      return
    }
    setCreating(true)
  }

  const nextStepControl = (
    <SegmentedControl
      aria-label="下一步"
      size="sm"
      className="self-start"
      value={draftReady ? 'ready' : 'backlog'}
      onValueChange={(v) => setDraftReady(v === 'ready')}
      options={[
        { value: 'backlog', label: '先放积压' },
        { value: 'ready', label: '直接开工' },
      ]}
    />
  )

  const renderCreateForm = (mobile: boolean) => (
    <div
      data-testid="ticket-create-form"
      className={
        mobile
          ? 'flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4'
          : 'oc-surface-card mx-4 mt-3 mb-2 flex flex-col gap-3.5 rounded-xl p-4'
      }
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="oc-icon-badge oc-icon-badge-accent mt-0.5 size-8 rounded-lg" aria-hidden>
            <Plus size={15} />
          </span>
          <div className="min-w-0">
            <h2
              className={
                mobile
                  ? 'text-title font-semibold tracking-tight text-fg'
                  : 'text-section font-semibold tracking-tight text-fg'
              }
            >
              新建单据
            </h2>
            <p className="mt-0.5 text-caption text-muted">
              先记入积压最稳妥；确定要马上处理时再选直接开工。
            </p>
          </div>
        </div>
        {!mobile && (
          <IconButton
            type="button"
            size="sm"
            shape="square"
            aria-label="关闭新建表单"
            onClick={() => setCreating(false)}
          >
            <X size={16} />
          </IconButton>
        )}
      </div>
      <div className={mobile ? 'flex flex-col gap-3' : 'flex flex-wrap items-end gap-3'}>
        <Field label="类型" className={mobile ? undefined : 'w-32'}>
          <Select
            aria-label="单据类型"
            inputSize="sm"
            value={draftType}
            onValueChange={(v) => setDraftType(v as TicketType)}
            options={TICKET_TYPES.map((t) => ({ value: t, label: TICKET_TYPE_LABEL[t] }))}
          />
        </Field>
        <Field label="标题" required className={mobile ? undefined : 'min-w-[12rem] flex-1'}>
          <Input
            aria-label="单据标题"
            inputSize="sm"
            placeholder="一句话说明要解决什么"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !board.createBusy) void submitCreate()
            }}
          />
        </Field>
      </div>
      <Field label="正文" hint="支持 Markdown：复现步骤、验收标准、范围内外">
        <textarea
          aria-label="单据正文"
          data-testid="ticket-create-body"
          placeholder="复现步骤 / 验收标准 / 范围内外"
          className={
            mobile
              ? 'oc-field-control min-h-28 w-full rounded-lg border border-border-control bg-surface px-3.5 py-2.5 text-base leading-relaxed text-fg outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-ring'
              : 'oc-field-control min-h-20 w-full rounded-lg border border-border-control bg-surface px-3.5 py-2.5 text-base leading-relaxed text-fg outline-none focus:border-accent focus-visible:ring-2 focus-visible:ring-ring md:text-sm'
          }
          value={draftBody}
          onChange={(e) => setDraftBody(e.target.value)}
        />
      </Field>
      <div className="oc-surface-recessed flex flex-col gap-2 rounded-xl p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-meta font-medium text-fg">下一步</span>
          {nextStepControl}
        </div>
        <p className="text-caption text-muted">
          积压里的单 AI 不会处理；直接开工会进入流水线第一站。
        </p>
      </div>
      <div className={mobile ? 'mt-auto flex gap-2' : 'flex items-center gap-2 border-t border-border/60 pt-3'}>
        <Button
          type="button"
          size="sm"
          variant="primary"
          aria-label="创建"
          data-testid="ticket-create-submit"
          className={mobile ? 'flex-1' : undefined}
          loading={board.createBusy}
          disabled={board.createBusy}
          onClick={() => void submitCreate()}
        >
          {board.createBusy ? '创建中…' : '创建单据'}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => setCreating(false)}>
          {mobile ? '关闭' : '收起'}
        </Button>
      </div>
    </div>
  )

  const configMenu = (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <IconButton
          type="button"
          size="sm"
          shape="square"
          data-testid="taskboard-config-menu"
          aria-label="更多配置"
          title="更多"
          className="size-8 shrink-0 rounded-lg text-muted hover:bg-hover hover:text-fg"
        >
          <MoreHorizontal size={16} strokeWidth={1.75} aria-hidden="true" />
        </IconButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[12.5rem]">
        {currentProject ? (
          <DropdownMenuItem data-testid="project-edit-open" onSelect={() => setProjectMode("edit")}>
            <FolderCog size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>管理项目</span>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem data-testid="project-create-open" onSelect={() => setProjectMode("create")}>
          <FolderPlus size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>新建工作项目</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          data-testid="stage-settings-open"
          disabled={!board.projectId}
          onSelect={() => setStageSettingsOpen(true)}
        >
          <Workflow size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>流水线配置</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-testid="template-library-open" onSelect={() => setTemplatesOpen(true)}>
          <Library size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>流水线模板</span>
        </DropdownMenuItem>
        <DropdownMenuItem data-testid="board-settings-open" onSelect={() => setGuardrailsOpen(true)}>
          <Settings size={14} strokeWidth={1.75} aria-hidden="true" />
          <span>护栏设置</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const panelId = `taskboard-section-panel-${sectionView}`

  const renderTaskContent = () => {
    if (!bootstrapReady || (board.loading && !board.tickets)) {
      return (
        <div className="px-4">
          <ListSkeleton rows={6} variant={effectiveTaskView === 'board' ? 'card' : 'row'} />
        </div>
      )
    }
    if (bootstrapError) {
      return (
        <EmptyState
          icon={Kanban}
          title="任务面板加载失败"
          hint={bootstrapError}
          action={
            <Button type="button" variant="secondary" onClick={() => setBootstrapReloadTick((n) => n + 1)}>
              重试
            </Button>
          }
        />
      )
    }
    if (board.error) {
      return (
        <EmptyState
          icon={Kanban}
          title="任务面板加载失败"
          hint={board.error}
          action={
            <Button type="button" variant="secondary" onClick={() => void board.refresh()}>
              重试
            </Button>
          }
        />
      )
    }
    if (activeBoardProjectId && !board.projectId && board.loading) {
      return (
        <div className="px-4">
          <ListSkeleton rows={6} variant={effectiveTaskView === 'board' ? 'card' : 'row'} />
        </div>
      )
    }
    if (!activeBoardProjectId || !board.projectId || (board.projectId !== activeBoardProjectId && !board.board)) {
      return (
        <EmptyState
          icon={Kanban}
          title="还没有项目"
          hint="新建一个项目后即可开始建单。创建时会自动带上四条默认流水线。"
          action={
            <Button type="button" data-testid="board-empty-create-project" onClick={() => setProjectMode('create')}>
              <FolderPlus size={14} />
              新建工作项目
            </Button>
          }
        />
      )
    }
    if (effectiveTaskView === 'board') {
      return (
        <BoardColumns
          columns={board.board?.columns ?? []}
          backlogTickets={board.board?.backlog?.tickets ?? []}
          inboxTickets={board.board?.inbox ?? []}
          ticketTypeLabel={shownType ? TICKET_TYPE_LABEL[shownType] : undefined}
          onOpenTicket={openTicket}
          renderActions={(ticket) => renderActions(ticket, 'board')}
          onMove={(ticket, toStageId) => void runMove(ticket, toStageId)}
          onCreateTicket={openCreate}
          onOpenStageSettings={() => setStageSettingsOpen(true)}
          onOpenTemplates={() => setTemplatesOpen(true)}
        />
      )
    }
    return (
      <TicketListView
        tickets={board.tickets ?? []}
        scopeKey={board.projectId}
        query={board.listQuery}
        agents={board.agents}
        onQueryChange={(q) => void board.applyListQuery(q)}
        onOpenTicket={openTicket}
        renderActions={(ticket) => renderActions(ticket, 'board')}
        total={board.listTotal}
        onLoadMore={() => void board.loadMoreTickets()}
        loadingMore={board.listLoadingMore}
        onCreateTicket={openCreate}
      />
    )
  }

  return (
    <div data-testid="taskboard-root" className="flex h-full min-h-0 flex-col bg-bg">
      <WorkspaceShellHeader
        onOpenMobileNav={onOpenMobileNav}
        sidebarCollapsed={sidebarCollapsed}
        onExpandSidebar={onExpandSidebar}
        sessionUnreadCount={sessionUnreadCount}
        updateAvailable={updateAvailable}
        onReloadForUpdate={onReloadForUpdate}
        contentClassName="gap-x-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate text-title font-semibold tracking-tight text-fg">任务面板</h1>
        </div>
        <div
          data-testid="taskboard-responsive-toolbar"
          className="ml-auto flex min-w-0 items-center gap-1.5 sm:gap-2"
        >
          {activeProjects.length >= 2 && (
            <span className="oc-inline-select flex min-w-0 max-w-[10.5rem] items-center gap-1 sm:max-w-[16rem] md:max-w-[20rem]">
              <FolderKanban
                size={14}
                strokeWidth={1.75}
                aria-hidden="true"
                className="shrink-0 text-faint"
              />
              <Select
                id="taskboard-project-select"
                data-testid="taskboard-project-select"
                aria-label="切换看板项目"
                title={
                  currentProject?.name
                    ? `${currentProject.name} (${currentProject.key})`
                    : currentProject?.key
                }
                inputSize="sm"
                value={activeBoardProjectId ?? ""}
                onValueChange={(nextId) => {
                  setActiveBoardProjectId(nextId || null);
                  if (nextId) writeLastProjectId(nextId);
                }}
                options={activeProjects.map((p) => {
                  const baseLabel = p.name || p.key;
                  const duplicated =
                    Boolean(p.name) &&
                    activeProjects.some((other) => other.id !== p.id && other.name === p.name);
                  return {
                    value: p.id,
                    label: duplicated ? `${baseLabel} (${p.key})` : baseLabel,
                  };
                })}
                className="w-auto min-w-0 max-w-full"
              />
            </span>
          )}
          <Button
            type="button"
            size="sm"
            variant="primary"
            className="shrink-0"
            data-testid="ticket-create-toggle"
            disabled={!board.projectId}
            aria-expanded={creating}
            onClick={() => setCreating((v) => !v)}
          >
            <Plus size={14} />
            新建单据
          </Button>
          {configMenu}
        </div>
      </WorkspaceShellHeader>

      <div className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2 border-b border-border/75 px-4 pt-2 sm:px-6">
        <Tabs
          variant="underline"
          size="md"
          bordered={false}
          value={sectionView}
          onValueChange={switchSection}
          layout="scroll"
          idBase="taskboard-section"
          mountedPanels={[sectionView]}
          aria-label="任务面板功能"
          items={[
            { value: "tasks", label: "任务" },
            { value: "cost", label: "成本" },
            { value: "weekly", label: "周报" },
          ]}
        />
        {taskView && (
          <div className="flex shrink-0 items-center gap-2 pb-1.5">
            <button
              type="button"
              data-testid="taskboard-layout-toggle"
              aria-label={effectiveTaskView === "board" ? "切换到列表展示" : "切换到看板展示"}
              title={effectiveTaskView === "board" ? "切换到列表展示" : "切换到看板展示"}
              onClick={toggleTaskView}
              className="oc-btn-tactile inline-flex shrink-0 items-center gap-0.5 rounded-lg border border-border/75 bg-bg p-0.5 text-caption font-medium outline-none transition-colors hover:border-border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-bg [@media(hover:none)]:min-h-11"
            >
              <span
                aria-hidden
                className={
                  effectiveTaskView === "board"
                    ? "inline-flex items-center gap-1 rounded-md bg-hover px-2 py-1 text-fg"
                    : "inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted"
                }
              >
                <Kanban size={13} strokeWidth={1.75} />
                <span className="hidden md:inline">看板</span>
              </span>
              <span
                aria-hidden
                className={
                  effectiveTaskView === "list"
                    ? "inline-flex items-center gap-1 rounded-md bg-hover px-2 py-1 text-fg"
                    : "inline-flex items-center gap-1 rounded-md px-2 py-1 text-muted"
                }
              >
                <List size={13} strokeWidth={1.75} />
                <span className="hidden md:inline">列表</span>
              </span>
            </button>
            {effectiveTaskView === "board" && (
              <span className="oc-inline-select flex min-w-0 items-center">
                <Select
                  aria-label="看板类型"
                  className="w-auto min-w-0"
                  inputSize="sm"
                  value={shownType}
                  onValueChange={(v) => switchTicketType(v as TicketType)}
                  options={TICKET_TYPES.map((t) => ({ value: t, label: TICKET_TYPE_LABEL[t] }))}
                  placeholder="单据类型"
                />
              </span>
            )}
          </div>
        )}
      </div>

      {creating && desktop && renderCreateForm(false)}

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`taskboard-section-tab-${sectionView}`}
        className={taskView ? "flex min-h-0 flex-1 flex-col pt-3" : "flex min-h-0 flex-1 flex-col"}
      >
        {view === "cost" ? (
          <CostStatsView auth={auth} projectId={activeBoardProjectId} />
        ) : view === "weekly" ? (
          <WeeklyReportView auth={auth} projectId={activeBoardProjectId} />
        ) : (
          renderTaskContent()
        )}
      </div>

      <ProjectSettings
        auth={auth}
        agents={board.agents}
        current={currentProject}
        mode={projectMode}
        onModeChange={setProjectMode}
        hideTrigger
        onCreate={async (input) => {
          const created = await board.createProject(input);
          if (created) {
            setBootstrapProjects((prev) => {
              const list = prev ?? [];
              return list.some((p) => p.id === created.id) ? list : [...list, created];
            });
            setActiveBoardProjectId(created.id);
            writeLastProjectId(created.id);
          }
          return created;
        }}
        onPatch={async (id, input) => {
          const updated = await board.patchProject(id, input);
          if (updated) {
            setBootstrapProjects((prev) =>
              prev ? prev.map((p) => (p.id === updated.id ? updated : p)) : prev,
            );
          }
          return updated;
        }}
        onArchive={async (id) => {
          const archived = await board.archiveProject(id);
          if (archived) {
            setBootstrapProjects((prev) =>
              prev ? prev.map((p) => (p.id === id ? { ...p, archivedAt: Date.now() } : p)) : prev,
            );
            if (activeBoardProjectId === id) {
              const next = activeProjects.find((p) => p.id !== id);
              setActiveBoardProjectId(next?.id ?? null);
              if (next) writeLastProjectId(next.id);
            }
          }
          return archived;
        }}
        onUnarchive={async (id) => {
          const restored = await board.unarchiveProject(id);
          if (restored) {
            setBootstrapProjects((prev) => {
              const list = prev ?? [];
              const exists = list.some((p) => p.id === restored.id);
              return exists
                ? list.map((p) => (p.id === restored.id ? restored : p))
                : [...list, restored];
            });
          }
          return Boolean(restored);
        }}
      />
      <StageSettings
        auth={auth}
        projectId={board.projectId}
        onChanged={() => void board.reconcile()}
        open={stageSettingsOpen}
        onOpenChange={setStageSettingsOpen}
        hideTrigger
      />
      <TemplateLibrary
        auth={auth}
        agents={board.agents}
        projectId={board.projectId}
        onChanged={() => void board.reconcile()}
        open={templatesOpen}
        onOpenChange={setTemplatesOpen}
        hideTrigger
      />
      <BoardSettingsPanel
        auth={auth}
        open={guardrailsOpen}
        onOpenChange={setGuardrailsOpen}
        hideTrigger
      />

      {!desktop && (
        <Sheet
          open={creating}
          onOpenChange={(next) => {
            if (!next) setCreating(false)
          }}
          side="bottom"
          srTitle="新建单据"
        >
          <div className="flex items-center justify-end px-3 pt-2">
            <IconButton
              type="button"
              size="sm"
              shape="square"
              aria-label="关闭"
              data-testid="ticket-create-close"
              onClick={() => setCreating(false)}
            >
              <X size={16} />
            </IconButton>
          </div>
          {renderCreateForm(true)}
        </Sheet>
      )}

      <TicketDrawer
        auth={auth}
        ticket={selected}
        ticketRef={ticketId}
        open={!!ticketId}
        desktop={desktop}
        agents={board.agents}
        stages={(board.board?.columns ?? []).map((c) => c.stage).filter(Boolean)}
        sessionIds={sessionIds}
        startEditing={reviseOpen}
        actions={actionTicket ? renderActions(actionTicket, 'drawer') : null}
        onClose={() => {
          setReviseOpen(false)
          onOpenTicket(null)
        }}
        onReconcile={() => void board.reconcile()}
        onTicketUpdated={board.replaceTicket}
        onDetailLoaded={setDetailTicket}
        onOpenSession={onOpenSession}
        onConfigureStage={() => { setReviseOpen(false); onOpenTicket(null); setStageSettingsOpen(true) }}
      />
      {confirmEl}
      {promptEl}
    </div>
  )
}
