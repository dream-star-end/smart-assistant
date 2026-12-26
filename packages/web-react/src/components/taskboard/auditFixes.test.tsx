/**
 * 任务面板阶段 B 修复的回归用例(对应 docs/audit/taskboard.md §4 各条编号)。
 * 每条逻辑改动至少一个用例;纯视觉项(T-09 / T-10 布局 / T-11 / T-24 / T-25 / T-28)以 ui-preview after 截图为证。
 */
import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { type ComponentProps, type ReactNode, StrictMode, useState } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { api } from '../../lib/api'
import { createMemoryAuthSession } from '../../lib/authSession'
import {
  ACTIVE_LIST_STATUSES,
  type BoardAgent,
  LAST_PROJECT_STORAGE_KEY,
  type PipelineStage,
  type Project,
  TICKET_STATUS_LABEL,
  type Ticket,
  type TicketComment,
  type WeeklyReport,
  taskboardApi,
} from '../../lib/taskboard'
import { ToastProvider, TooltipProvider } from '../ui'
import { BoardSettingsPanel } from './BoardSettingsPanel'
import { CostStatsView } from './CostStatsView'
import { ProjectSettings } from './ProjectSettings'
import { TaskboardView } from './TaskboardView'
import { useTaskboardWorkspace } from './useTaskboardWorkspace'
import { TemplateLibrary } from './TemplateLibrary'
import { TicketCard } from './TicketCard'
import { TicketDrawer } from './TicketDrawer'
import { LIST_QUERY_DEBOUNCE_MS, TicketListView, countActiveFilters } from './TicketListView'
import { WeeklyReportView } from './WeeklyReportView'
import { loadBeforeAll } from '../../test/moduleLoad'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.removeItem(LAST_PROJECT_STORAGE_KEY)
  history.replaceState({}, '', '/')
})

loadBeforeAll(() => import('../MarkdownImpl'))
// Resolve the actual lazy module before timing interactions in ProjectSettings.
loadBeforeAll(() => import('../manage/MemoryProjectTab'))

const auth = createMemoryAuthSession(() => {}, 'tok-audit')

function project(over: Partial<Project> = {}): Project {
  return {
    id: 'p1',
    key: 'OCV5',
    name: 'V5 自用',
    description: null,
    workspace: null,
    labels: [],
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function stage(over: Partial<PipelineStage> = {}): PipelineStage {
  return {
    id: 's1',
    pipelineId: 'pipe1',
    ordinal: 0,
    name: '复现确认',
    kind: 'ai',
    agentId: 'coding-assistant',
    model: null,
    promptTemplate: null,
    toolsets: null,
    effort: null,
    patrolCron: null,
    patrolEnabled: true,
    patrolTimezone: 'Asia/Shanghai',
    quietHoursStart: null,
    quietHoursEnd: null,
    maxRunsPerDay: 20,
    timeoutSec: 2400,
    maxRetries: 1,
    circuitBreakerThreshold: 3,
    onSuccess: 'wait_human',
    onFailure: 'block',
    autoClose: false,
    entryCondition: null,
    exitChecklist: null,
    requireHumanAck: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function ticket(over: Partial<Ticket> = {}): Ticket {
  return {
    id: 't1',
    identifier: 'OCV5-42',
    projectId: 'p1',
    type: 'bug',
    title: '登录 500',
    body: '复现步骤',
    status: 'running',
    stageId: 's1',
    pipelineId: 'pipe1',
    priority: 'P0',
    severity: 'major',
    labels: [],
    assignee: 'agent:coding-assistant',
    reporter: 'user:default',
    source: 'manual',
    originSessionKey: null,
    dueDate: null,
    startDate: null,
    version: 3,
    blockedReason: null,
    stageLoopCount: 0,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    approvedBy: null,
    approvedAt: null,
    ...over,
  }
}

const pipeline = {
  id: 'pipe1',
  projectId: 'p1',
  name: '问题单默认线',
  ticketType: 'bug' as const,
  isDefault: true,
  createdAt: 1,
  updatedAt: 1,
}

function stubBoard(input: {
  columns?: Array<{ stage: PipelineStage; tickets: Ticket[] }>
  backlog?: Ticket[]
  inbox?: Ticket[]
  list?: Ticket[]
} = {}) {
  const columns = input.columns ?? [{ stage: stage(), tickets: [] }]
  const backlog = input.backlog ?? []
  const inbox = input.inbox ?? []
  const listProjects = vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([project()])
  const listAgents = vi
    .spyOn(taskboardApi, 'listAgents')
    .mockResolvedValue([{ id: 'coding-assistant', name: '编码助手' }])
  const listTickets = vi.spyOn(taskboardApi, 'listTickets').mockImplementation(async (_a, q) => {
    if (q?.status === 'backlog') return { items: backlog, total: backlog.length }
    const items = input.list ?? [...backlog, ...inbox, ...columns.flatMap((c) => c.tickets)]
    return { items, total: items.length }
  })
  const getProjectBoard = vi.spyOn(taskboardApi, 'getProjectBoard').mockResolvedValue({
    project: project(),
    pipeline,
    ticketType: 'bug',
    columns,
    inbox,
    backlog: { tickets: backlog },
  })
  return { listProjects, listAgents, listTickets, getProjectBoard }
}

function renderBoard(over: Partial<ComponentProps<typeof TaskboardView>> = {}) {
  return render(
    <ToastProvider>
      <TooltipProvider>
        <TaskboardView
          auth={auth}
          view="board"
          ticketId={null}
          onViewChange={() => {}}
          onOpenTicket={() => {}}
          onOpenMobileNav={() => {}}
          {...over}
        />
      </TooltipProvider>
    </ToastProvider>,
  )
}

function renderWorkspace(session = auth) {
  type Props = Pick<ComponentProps<typeof TaskboardView>, 'auth' | 'ticketType'>
  const initialProps: Props = { auth: session }
  return renderHook((props: Props) => useTaskboardWorkspace({
    ...props, view: 'board', ticketId: null,
    onViewChange: () => {}, onOpenTicket: () => {}, onOpenMobileNav: () => {},
  }), { initialProps, wrapper: ToastProvider })
}

async function openConfigMenu() {
  const trigger = await screen.findByTestId('taskboard-config-menu')
  trigger.focus()
  await act(async () => {
    fireEvent.keyDown(trigger, { key: 'Enter' })
  })
}

function mockDrawerApis(t: Ticket) {
  vi.spyOn(taskboardApi, 'getTicketDetail').mockResolvedValue({
    ticket: t,
    pipeline,
    stage: stage(),
  })
  vi.spyOn(taskboardApi, 'listRuns').mockResolvedValue({ items: [], total: 0 })
  vi.spyOn(taskboardApi, 'listTimeline').mockResolvedValue([])
}

function wrap(node: ReactNode) {
  return render(
    <ToastProvider>
      <TooltipProvider>{node}</TooltipProvider>
    </ToastProvider>,
  )
}

describe('T-01 首屏一次加载即拿到 projects / agents', () => {
  test('锁定项目复用首屏项目列表；无需等对账即有「管理项目」与执行者筛选', async () => {
    const { listProjects, listAgents, getProjectBoard } = stubBoard({
      columns: [{ stage: stage(), tickets: [ticket()] }],
    })
    renderBoard({ view: 'list' })
    expect(await screen.findByText('登录 500')).toBeInTheDocument()
    await waitFor(() => {
      expect(getProjectBoard).toHaveBeenCalledTimes(1)
    })
    // 工作区选项目和看板初始化共享同一份响应，不再串行重复请求。
    expect(listProjects).toHaveBeenCalledTimes(1)
    expect(listAgents).toHaveBeenCalledTimes(1)
    // agents 没有被抢跑丢掉:执行者筛选里有具名 agent(jsdom 是窄屏,先展开筛选面板)。
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }))
    const assignee = screen.getByLabelText('按执行助手筛选')
    fireEvent.click(assignee)
    expect(
      [...document.querySelectorAll('[role="option"]')].map((o) => o.getAttribute('data-value')),
    ).toContain('agent:coding-assistant')
    fireEvent.keyDown(assignee, { key: 'Escape' })
    // projects 没有被丢掉:「管理项目」入口第一屏就在(以前要等 60s 对账)。
    await openConfigMenu()
    expect(await screen.findByTestId('project-edit-open')).toBeInTheDocument()
  })

  test('执行者请求未返回时已显示任务和管理入口；返回后原位补齐筛选，无重复请求', async () => {
    const { listProjects, listAgents, getProjectBoard, listTickets } = stubBoard({ list: [ticket()] })
    let release!: (items: BoardAgent[]) => void
    listAgents.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    function Board() {
      const [view, setView] = useState<ComponentProps<typeof TaskboardView>['view']>('board')
      return (
        <TaskboardView auth={auth} view={view} ticketId={null}
          onViewChange={setView} onOpenTicket={() => {}} onOpenMobileNav={() => {}} />
      )
    }
    render(
      <StrictMode>
        <ToastProvider><TooltipProvider><Board /></TooltipProvider></ToastProvider>
      </StrictMode>,
    )
    expect(await screen.findByText('登录 500')).toBeInTheDocument()
    await openConfigMenu()
    expect(await screen.findByTestId('project-edit-open')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('taskboard-layout-toggle'))
    await waitFor(() => expect(screen.getByTestId('taskboard-config-menu')).toHaveFocus())
    fireEvent.click(screen.getByRole('button', { name: /^筛选/ }))
    const assignee = screen.getByLabelText('按执行助手筛选')
    fireEvent.click(assignee)
    expect(screen.getByRole('option', { name: '全部执行助手' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: '编码助手' })).not.toBeInTheDocument()
    await act(async () => { release([{ id: 'coding-assistant', name: '编码助手' }]) })
    expect(assignee).toHaveAttribute('aria-expanded', 'true')
    expect(await screen.findByRole('option', { name: '编码助手' })).toBeInTheDocument()
    expect(listProjects).toHaveBeenCalledTimes(1)
    expect(listAgents).toHaveBeenCalledTimes(1)
    expect(getProjectBoard).toHaveBeenCalledTimes(1)
    expect(listTickets.mock.calls.map(([, query]) => query?.status).sort()).toEqual(
      [ACTIVE_LIST_STATUSES, 'backlog', 'done,canceled'].sort(),
    )
  })

  test('项目请求期间切换深链类型，首屏只拉最终类型且任务页正常落地', async () => {
    const { listProjects, getProjectBoard } = stubBoard({ list: [ticket({ type: 'feature' })] })
    let release!: (items: Project[]) => void
    listProjects.mockImplementationOnce(() => new Promise((resolve) => { release = resolve }))
    const { result, rerender } = renderWorkspace()
    await waitFor(() => expect(listProjects).toHaveBeenCalledTimes(1))
    rerender({ auth, ticketType: 'feature' })
    await act(async () => { release([project()]) })
    expect(getProjectBoard).toHaveBeenCalledTimes(1)
    expect(getProjectBoard).toHaveBeenCalledWith(auth, 'p1', 'feature')
    expect(result.current.board.tickets?.map((t) => t.identifier)).toEqual(['OCV5-42'])
  })

  test('切项目重新核对项目列表；对账不等执行者，旧名单不能覆盖新响应', async () => {
    const { listProjects, listAgents, getProjectBoard } = stubBoard()
    const p2 = project({ id: 'p2', name: '文档站', key: 'DOCS' })
    getProjectBoard.mockImplementation(async (_a, id) => ({
      project: id === p2.id ? p2 : project(),
      pipeline: { ...pipeline, projectId: id }, ticketType: 'bug' as const,
      columns: [], inbox: [], backlog: { tickets: [] },
    }))
    listProjects.mockResolvedValueOnce([project(), p2])
      .mockResolvedValue([project(), { ...p2, name: '文档站新版' }])
    let first!: (items: BoardAgent[]) => void
    let slow!: (items: BoardAgent[]) => void
    listAgents.mockImplementationOnce(() => new Promise((resolve) => { first = resolve }))
      .mockResolvedValueOnce([{ id: 'p2', name: '二号' }])
      .mockImplementationOnce(() => new Promise((resolve) => { slow = resolve }))
    const { result } = renderWorkspace()
    await waitFor(() => expect(result.current.board.board).not.toBeNull())
    await act(async () => { result.current.setActiveBoardProjectId('p2') })
    expect(result.current.currentProject?.name).toBe('文档站新版')
    expect(result.current.board.board?.project.id).toBe('p2')
    expect(getProjectBoard).toHaveBeenLastCalledWith(auth, 'p2', undefined)
    expect(listProjects).toHaveBeenCalledTimes(2)
    await act(async () => { first([{ id: 'old', name: '旧名单' }]) })
    expect(result.current.board.agents.map((a) => a.id)).toEqual(['p2'])
    await act(async () => { await result.current.board.reconcile() })
    expect(getProjectBoard).toHaveBeenCalledTimes(3)
    expect(result.current.board.agents.map((a) => a.id)).toEqual(['p2'])
    await act(async () => { await result.current.board.refresh() })
    await act(async () => { slow([]) })
    expect(result.current.board.agents.map((a) => a.id)).toEqual(['coding-assistant'])
    expect(listProjects).toHaveBeenCalledTimes(4)
    expect(listAgents).toHaveBeenCalledTimes(4)
  })

  test('同一会话切换账号后不沿用旧项目或慢响应，空项目列表也只请求一次', async () => {
    const session = createMemoryAuthSession(() => {}, 'first')
    const { listProjects, listAgents, getProjectBoard } = stubBoard()
    let first!: (items: BoardAgent[]) => void
    listAgents.mockImplementationOnce(() => new Promise((resolve) => { first = resolve }))
      .mockRejectedValueOnce(new Error('执行者暂不可用'))
    const { result, rerender } = renderWorkspace(session)
    await waitFor(() => expect(result.current.board.board).not.toBeNull())
    listProjects.mockResolvedValue([])
    session.commitToken(session.beginIdentity(), 'second')
    rerender({ auth: session })
    await waitFor(() => expect(result.current.board.projects).toEqual([]))
    await act(async () => { first([{ id: 'old', name: '旧名单' }]) })
    expect(result.current.board.agents).toEqual([])
    expect(result.current.currentProject).toBeNull()
    expect(result.current.board.error).toBeNull()
    expect(result.current.board.loading).toBe(false)
    expect(getProjectBoard).toHaveBeenCalledTimes(1)
    expect(listProjects).toHaveBeenCalledTimes(2)
    expect(listAgents).toHaveBeenCalledTimes(2)
  })
})

describe('T-03 看板接口失败落到错误态并可重试', () => {
  test('首个项目请求失败不提前拉看板；重试只重新拉一次项目', async () => {
    const { listProjects, getProjectBoard, listAgents } = stubBoard({ list: [ticket()] })
    listProjects.mockRejectedValueOnce(new Error('项目暂不可用'))
    renderBoard()
    expect(await screen.findByText('项目暂不可用')).toBeInTheDocument()
    expect(getProjectBoard).not.toHaveBeenCalled()
    expect(listAgents).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(await screen.findByText('登录 500')).toBeInTheDocument()
    expect(listProjects).toHaveBeenCalledTimes(2)
    expect(getProjectBoard).toHaveBeenCalledTimes(1)
  })

  test('getProjectBoard 502 → 「我的任务加载失败」+ 重试；重试成功后画出看板', async () => {
    const { getProjectBoard, listProjects, listAgents } = stubBoard({ columns: [{ stage: stage(), tickets: [ticket()] }] })
    getProjectBoard.mockRejectedValueOnce(new Error('网关 502：上游任务服务暂时不可用'))
    renderBoard()
    expect(await screen.findByText('我的任务加载失败')).toBeInTheDocument()
    expect(screen.getByText('网关 502：上游任务服务暂时不可用')).toBeInTheDocument()
    expect(screen.queryByText(/还没有.*流水线/)).not.toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '重试' }))
    })
    expect(await screen.findByText('登录 500')).toBeInTheDocument()
    expect(getProjectBoard).toHaveBeenCalledTimes(2)
    expect(listProjects).toHaveBeenCalledTimes(2)
    expect(listAgents).toHaveBeenCalledTimes(2)
  })
})

describe('T-04 默认「进行中」筛选可见、可回到', () => {
  test('默认状态显示「进行中（默认）」且不计入筛选数；选「全部」后计 1 个筛选，清除回到进行中', () => {
    const onQueryChange = vi.fn()
    const { rerender } = wrap(
      <TicketListView
        tickets={[ticket()]}
        query={{ status: ACTIVE_LIST_STATUSES }}
        onQueryChange={onQueryChange}
      />,
    )
    // jsdom 是窄屏:先展开筛选面板。
    fireEvent.click(screen.getByRole('button', { name: '筛选' }))
    const status = screen.getByLabelText('按状态筛选')
    expect(status).toHaveTextContent('进行中（默认）')
    expect(screen.queryByRole('button', { name: '清除筛选' })).not.toBeInTheDocument()
    expect(countActiveFilters({ status: ACTIVE_LIST_STATUSES })).toBe(0)

    fireEvent.click(status)
    fireEvent.click(document.querySelector('[role="option"][data-value=""]')!)
    expect(onQueryChange).toHaveBeenLastCalledWith({ status: undefined })

    rerender(
      <ToastProvider>
        <TooltipProvider>
          <TicketListView tickets={[ticket()]} query={{}} onQueryChange={onQueryChange} />
        </TooltipProvider>
      </ToastProvider>,
    )
    expect(countActiveFilters({})).toBe(1)
    expect(screen.getByLabelText('按状态筛选')).toHaveTextContent('全部状态（含已完成 / 已取消）')
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(onQueryChange).toHaveBeenLastCalledWith({ status: ACTIVE_LIST_STATUSES })
  })
})

describe('T-13 搜索输入 debounce', () => {
  test('连输 3 个字符只发一次请求，且带最终值', () => {
    vi.useFakeTimers()
    const onQueryChange = vi.fn()
    wrap(
      <TicketListView
        tickets={[ticket()]}
        query={{ status: ACTIVE_LIST_STATUSES }}
        onQueryChange={onQueryChange}
      />,
    )
    const search = screen.getByLabelText('搜索任务') as HTMLInputElement
    fireEvent.change(search, { target: { value: 'a' } })
    fireEvent.change(search, { target: { value: 'ab' } })
    fireEvent.change(search, { target: { value: 'abc' } })
    expect(search.value).toBe('abc')
    expect(onQueryChange).not.toHaveBeenCalled()
    act(() => {
      vi.advanceTimersByTime(LIST_QUERY_DEBOUNCE_MS + 10)
    })
    expect(onQueryChange).toHaveBeenCalledTimes(1)
    expect(onQueryChange).toHaveBeenCalledWith({ status: ACTIVE_LIST_STATUSES, q: 'abc' })
  })

  test('中文输入法组合期间不发，compositionend 后才发', () => {
    vi.useFakeTimers()
    const onQueryChange = vi.fn()
    wrap(
      <TicketListView
        tickets={[ticket()]}
        query={{ status: ACTIVE_LIST_STATUSES }}
        onQueryChange={onQueryChange}
      />,
    )
    const search = screen.getByLabelText('搜索任务')
    fireEvent.compositionStart(search)
    fireEvent.change(search, { target: { value: 'deng' } })
    act(() => {
      vi.advanceTimersByTime(LIST_QUERY_DEBOUNCE_MS * 3)
    })
    expect(onQueryChange).not.toHaveBeenCalled()
    fireEvent.change(search, { target: { value: '登录' } })
    fireEvent.compositionEnd(search)
    act(() => {
      vi.advanceTimersByTime(LIST_QUERY_DEBOUNCE_MS + 10)
    })
    expect(onQueryChange).toHaveBeenCalledTimes(1)
    expect(onQueryChange).toHaveBeenCalledWith({ status: ACTIVE_LIST_STATUSES, q: '登录' })
  })
})

describe('T-16 空态给出下一步', () => {
  test('零任务 → 展示 4 列看板并在待开始列给出「新建任务」入口', async () => {
    stubBoard({ columns: [{ stage: stage(), tickets: [] }] })
    renderBoard()
    expect(await screen.findByTestId('taskboard-col-todo')).toBeInTheDocument()
    expect(screen.getByTestId('taskboard-col-queued')).toBeInTheDocument()
    expect(screen.getByTestId('taskboard-col-running')).toBeInTheDocument()
    expect(screen.getByTestId('taskboard-col-done')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('board-empty-create'))
    expect(await screen.findByTestId('ticket-create-form')).toBeInTheDocument()
  })

  test('没有流水线也能正常工作 → 优雅呈现 4 列看板，零「请先配置流水线」劝退提示', async () => {
    stubBoard({ columns: [] })
    renderBoard()
    expect(await screen.findByTestId('taskboard-col-todo')).toBeInTheDocument()
    expect(screen.queryByText(/还没有.*流水线/)).not.toBeInTheDocument()
    expect(screen.queryByTestId('board-empty-configure')).not.toBeInTheDocument()
  })

  test('列表默认视图为空 → 「没有进行中的任务」而不是「没有符合筛选的任务」', () => {
    const onCreate = vi.fn()
    wrap(
      <TicketListView
        tickets={[]}
        query={{ status: ACTIVE_LIST_STATUSES }}
        onQueryChange={() => {}}
        onCreateTicket={onCreate}
      />,
    )
    expect(screen.getByText('没有进行中的任务')).toBeInTheDocument()
    expect(screen.queryByText('没有符合筛选的任务')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('list-empty-create'))
    expect(onCreate).toHaveBeenCalledTimes(1)
  })

  test('带筛选为空 → 「没有符合筛选的任务」+ 一键清除', () => {
    const onQueryChange = vi.fn()
    wrap(
      <TicketListView
        tickets={[]}
        query={{ status: ACTIVE_LIST_STATUSES, type: 'bug' }}
        onQueryChange={onQueryChange}
      />,
    )
    expect(screen.getByText('没有符合筛选的任务')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: '清除筛选' })[0])
    expect(onQueryChange).toHaveBeenCalledWith({ status: ACTIVE_LIST_STATUSES })
  })
})

describe('T-05 / T-06 / T-07 / T-30 单据抽屉', () => {
  test('抽屉常驻关闭按钮；次要动作通过有标签菜单可达，确认框保留清晰文案', async () => {
    const running = ticket({ allowedMoves: [] })
    stubBoard({ columns: [{ stage: stage(), tickets: [running] }] })
    mockDrawerApis(running)
    const onOpenTicket = vi.fn()
    renderBoard({ ticketId: 'OCV5-42', onOpenTicket })
    const drawer = await screen.findByTestId('ticket-drawer')
    expect(within(drawer).getByTestId('ticket-progress-steps')).toBeInTheDocument()
    const more = within(drawer).getByRole('button', { name: '更多任务操作' })
    more.focus()
    fireEvent.keyDown(more, { key: 'Enter' })
    expect(await screen.findByRole('menuitem', { name: '移回待开始' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '暂缓执行' })).toBeInTheDocument()
    const cancel = screen.getByRole('menuitem', { name: '取消任务' })
    cancel.focus()
    fireEvent.keyDown(cancel, { key: 'Enter' })
    const dialog = await screen.findByRole('dialog', { name: '取消任务「登录 500」？' })
    expect(within(dialog).getByRole('button', { name: '返回' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: '确认取消' })).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: '返回' }))
    })

    fireEvent.click(screen.getByTestId('ticket-drawer-close'))
    expect(onOpenTicket).toHaveBeenCalledWith(null)
  })

  test('OCV5-839 从「待拍板」深链直达任务单时，不污染全局 URL project 参数且自动对齐该单所属局部看板项目', async () => {
    const p1 = project({ id: 'p1', key: 'OCV5', name: 'V5 自用' })
    const p2 = project({ id: 'p2', key: 'DOCS', name: '文档站' })
    const waiting = ticket({
      id: 'tk-145',
      identifier: 'DOCS-145',
      projectId: 'p2',
      title: 'UX 持续迭代计划',
      status: 'waiting_human',
    })
    const stubs = stubBoard({ columns: [{ stage: stage(), tickets: [waiting] }], inbox: [waiting] })
    stubs.listProjects.mockResolvedValue([p1, p2])
    mockDrawerApis(waiting)
    history.replaceState({}, '', '/board?ticket=DOCS-145')
    render(
      <ToastProvider>
        <TooltipProvider>
          <TaskboardView
            auth={auth}
            view="board"
            ticketId="DOCS-145"
            onViewChange={() => {}}
            onOpenTicket={() => {}}
            onOpenMobileNav={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>,
    )

    const drawer = await screen.findByTestId('ticket-drawer')
    expect(within(drawer).getByText('UX 持续迭代计划')).toBeInTheDocument()
    expect(within(drawer).getByTestId('inbox-approve')).toBeInTheDocument()
    // 详情载入后自动对齐局部活跃看板项目到 p2，同时不改写全局 URL project 参数
    await waitFor(() => {
      expect(screen.getByTestId('taskboard-project-select')).toHaveAttribute('data-value', 'p2')
    })
    expect(new URLSearchParams(window.location.search).get('project')).toBeNull()
  })

  test('T-19 只有被点的按钮转圈，其余禁用', async () => {
    const running = ticket({
      allowedMoves: [
        {
          toStageId: null,
          action: 'return_to_backlog',
          label: '退回积压',
          requiresReason: false,
          requiresConfirm: false,
        },
      ],
    })
    stubBoard({ columns: [{ stage: stage(), tickets: [running] }] })
    mockDrawerApis({ ...running, allowedMoves: undefined })
    vi.spyOn(taskboardApi, 'moveTicket').mockImplementation(() => new Promise(() => {}))
    renderBoard({ ticketId: 'OCV5-42' })
    const drawer = await screen.findByTestId('ticket-drawer')
    const moveMenu = within(drawer).getByRole('button', { name: '更多任务操作' })
    moveMenu.focus()
    await act(async () => {
      fireEvent.keyDown(moveMenu, { key: 'Enter' })
    })
    const option = await screen.findByRole('menuitem', { name: '移回待开始' })
    option.focus()
    await act(async () => {
      fireEvent.keyDown(option, { key: 'Enter' })
    })
    await waitFor(() => {
      expect(moveMenu).toHaveAttribute('aria-busy', 'true')
      expect(moveMenu).toBeDisabled()
    })
    expect(screen.queryByRole('menuitem', { name: '移回待开始' })).not.toBeInTheDocument()
  })

  test('T-30 深链到不在已加载列表里的单，详情到位后也有状态操作', async () => {
    stubBoard({ columns: [{ stage: stage(), tickets: [ticket()] }] })
    const hidden = ticket({ id: 't-99', identifier: 'OCV5-99', title: '翻页之外的单', status: 'ready' })
    mockDrawerApis(hidden)
    renderBoard({ ticketId: 'OCV5-99' })
    expect(await screen.findByRole('heading', { name: '翻页之外的单' })).toBeInTheDocument()
    const drawer = await screen.findByTestId('ticket-drawer')
    const more = within(drawer).getByRole('button', { name: '更多任务操作' })
    more.focus()
    fireEvent.keyDown(more, { key: 'Enter' })
    expect(await screen.findByRole('menuitem', { name: '标记完成' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '暂缓执行' })).toBeInTheDocument()
  })

  test('T-27 乐观评论显示「我」与发送中，而不是 default', async () => {
    const t = ticket()
    mockDrawerApis(t)
    let resolveComment: (v: { ok: true; comment: TicketComment }) => void = () => {}
    vi.spyOn(taskboardApi, 'comment').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveComment = resolve
        }),
    )
    wrap(
      <TicketDrawer
        auth={auth}
        ticket={t}
        ticketRef={t.identifier}
        open
        desktop={false}
        agents={[]}
        stages={[stage()]}
        sessionIds={[]}
        onClose={() => {}}
        onReconcile={() => {}}
        onTicketUpdated={() => {}}
      />,
    )
    await screen.findByTestId('ticket-drawer-comment')
    fireEvent.change(screen.getByTestId('ticket-drawer-comment'), { target: { value: '先看看' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('ticket-drawer-comment-submit'))
    })
    const pendingItem = screen.getByTestId('ticket-timeline-item')
    expect(pendingItem).toHaveAttribute('data-pending', 'true')
    // OCV5-552 时间线：作者和「发送中…」在分组头里，未发出的人类评论作者显示「我」
    const pendingGroup = pendingItem.closest('[data-testid="ticket-timeline-group"]') as HTMLElement
    expect(pendingGroup).toHaveTextContent('我')
    expect(pendingGroup).toHaveTextContent('发送中')
    expect(pendingGroup).not.toHaveTextContent('default')
    await act(async () => {
      resolveComment({
        ok: true,
        comment: {
          id: 'c-1',
          ticketId: t.id,
          authorKind: 'human',
          author: 'user:alice',
          body: '先看看',
          runId: null,
          createdAt: Date.now(),
        },
      })
    })
    await waitFor(() => {
      const group = screen.getByTestId('ticket-timeline-group')
      expect(group).toHaveTextContent('alice')
      expect(group).not.toHaveTextContent('发送中')
      expect(screen.getByTestId('ticket-timeline-item')).not.toHaveAttribute('data-pending')
    })
  })
})

describe('T-08 状态术语统一', () => {
  test('卡片面向用户展示白话状态：待开始 / 等你确认 / 暂缓中 / 已完成 / 已取消', () => {
    expect(TICKET_STATUS_LABEL.done).toBe('已完成')
    expect(TICKET_STATUS_LABEL.canceled).toBe('已取消')
    wrap(<TicketCard ticket={ticket({ status: 'backlog' })} />)
    expect(screen.getByText('待开始')).toBeInTheDocument()
    expect(screen.queryByText('待立项')).not.toBeInTheDocument()
  })
})

describe('T-15 卡片语义', () => {
  test('容器不再是 role=button；标题是真按钮承载打开；操作按钮不嵌在按钮里', () => {
    const onOpen = vi.fn()
    wrap(
      <TicketCard
        ticket={ticket()}
        onOpen={onOpen}
        actions={
          <button type="button" data-testid="fake-action">
            批准
          </button>
        }
      />,
    )
    const card = screen.getByTestId('ticket-card')
    expect(card).not.toHaveAttribute('role')
    expect(card).not.toHaveAttribute('tabindex')
    const title = screen.getByRole('button', { name: '登录 500' })
    expect(title).toHaveAttribute('data-drag-through', 'true')
    fireEvent.click(title)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('fake-action').closest('[role="button"]')).toBeNull()
    expect(screen.getByTestId('ticket-assignee')).toHaveTextContent('coding-assistant')
  })

  test('紧凑态隐藏冗余状态徽章，暂缓卡片呈现柔和提示且带 shrink-0', () => {
    wrap(<TicketCard ticket={ticket({ status: 'ready' })} compact hideStatus />)
    expect(screen.queryByText('待执行')).not.toBeInTheDocument()
    expect(screen.getByTestId('ticket-card').className).toMatch(/\bshrink-0\b/)
    cleanup()
    wrap(<TicketCard ticket={ticket({ status: 'blocked', blockedReason: '等文案' })} compact hideStatus />)
    expect(screen.getByTestId('ticket-card').className).toMatch(/\bshrink-0\b/)
    expect(screen.getByTestId('ticket-paused-hint')).toHaveTextContent('暂缓中 · 等文案')
  })
})

describe('T-17 a11y 细节', () => {
  test('分区 Tabs 只给已挂载面板落 aria-controls，且面板真的在 DOM 里', async () => {
    stubBoard()
    renderBoard()
    const tab = await screen.findByRole('tab', { name: /任务看板/ })
    expect(tab).toHaveAttribute('aria-controls', 'taskboard-section-panel-tasks')
    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveAttribute('id', 'taskboard-section-panel-tasks')
    expect(panel).toHaveAttribute('aria-labelledby', 'taskboard-section-tab-tasks')
    expect(screen.getByRole('tab', { name: /定时任务/ })).not.toHaveAttribute('aria-controls')
    expect(screen.getByRole('tab', { name: /事件触发任务/ })).not.toHaveAttribute('aria-controls')
  })

  test('移动端「筛选」按钮收起时不落 aria-controls；展开后才指向面板', () => {
    wrap(
      <TicketListView
        tickets={[ticket()]}
        query={{ status: ACTIVE_LIST_STATUSES }}
        onQueryChange={() => {}}
      />,
    )
    const btn = screen.getByRole('button', { name: '筛选' })
    expect(btn).not.toHaveAttribute('aria-controls')
    fireEvent.click(btn)
    expect(btn).toHaveAttribute('aria-controls', 'ticket-list-advanced-filters')
    expect(document.getElementById('ticket-list-advanced-filters')).not.toBeNull()
  })
})

describe('T-22 护栏设置', () => {
  const settings = {
    maxConcurrentRuns: 2,
    maxRunsPerDay: 200,
    maxCostPerDayUsd: null,
    quietHoursStart: 23,
    quietHoursEnd: 8,
    circuitBreakerThreshold: 3,
    maxStageLoops: 5,
    maxRunsPerTick: 2,
    patrolPaused: false,
    usage: { runsToday: 3, costTodayUsd: 0, activeRuns: 1 },
  }

  test('清空数字输入不变 0；保存时校验；三个原本缺失的字段有输入项；静默开始=结束有提示', async () => {
    vi.spyOn(taskboardApi, 'getSettings').mockResolvedValue(settings)
    const patch = vi.spyOn(taskboardApi, 'patchSettings').mockResolvedValue({ ok: true, ...settings })
    wrap(<BoardSettingsPanel auth={auth} />)
    fireEvent.click(screen.getByTestId('board-settings-open'))
    const concurrent = (await screen.findByLabelText('同时执行上限')) as HTMLInputElement
    fireEvent.change(concurrent, { target: { value: '' } })
    expect(concurrent.value).toBe('')
    await act(async () => {
      fireEvent.click(screen.getByTestId('board-settings-save'))
    })
    expect(await screen.findByText('同时执行上限至少为 1')).toBeInTheDocument()
    expect(patch).not.toHaveBeenCalled()

    expect(screen.getByLabelText('连续失败熔断')).toHaveValue(3)
    expect(screen.getByLabelText('同一阶段最多打回次数')).toHaveValue(5)
    expect(screen.getByLabelText('每轮自动调度最多启动')).toHaveValue(2)

    fireEvent.change(concurrent, { target: { value: '4' } })
    fireEvent.change(screen.getByLabelText('连续失败熔断'), { target: { value: '6' } })
    fireEvent.click(screen.getByLabelText('静默结束'))
    fireEvent.click(document.querySelector('[role="option"][data-value="23"]')!)
    expect(screen.getByTestId('board-settings-quiet-hint')).toHaveTextContent('不设静默时段')
    await act(async () => {
      fireEvent.click(screen.getByTestId('board-settings-save'))
    })
    await waitFor(() => {
      expect(patch).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({ maxConcurrentRuns: 4, circuitBreakerThreshold: 6, quietHoursEnd: 23 }),
      )
    })
    // 用量块拆成三行,不再一句话塞五个数字。
    const usage = screen.getByTestId('board-settings-usage')
    expect(usage).toHaveTextContent('今天已执行')
    expect(usage).toHaveTextContent('正在执行')
  })
})

describe('T-23 二次确认与归档区', () => {
  test('停用项目记忆以正文标题二次确认；归档独立放在底部次要操作区（不再红色危险区）', async () => {
    const p = project({ workspaceSpec: { kind: 'isolated' } })
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([])
    vi.spyOn(taskboardApi, 'getProjectContext').mockResolvedValue({ version: 1, workspaceSpec: { kind: 'isolated' } })
    vi.spyOn(taskboardApi, 'listProjectMemories').mockResolvedValue({
      projectId: p.id,
      official: [{ projectId: p.id, slug: 'coding-conventions', contentSha256: 'sha', version: 2,
        content: '# 团队编码规范\n提交前运行单元测试。' }],
      candidates: [],
    })
    const deprecate = vi.spyOn(taskboardApi, 'deprecateProjectMemory').mockResolvedValue({
      ok: true,
      official: { projectId: p.id, slug: 'coding-conventions', contentSha256: 'sha', version: 3, deprecated: true },
    })
    wrap(
      <ProjectSettings
        auth={auth}
        current={p}
        onCreate={async () => null}
        onPatch={async () => null}
        onArchive={async () => false}
        onUnarchive={async () => false}
      />,
    )
    fireEvent.click(screen.getByTestId('project-edit-open'))
    const deprecateBtn = await screen.findByTestId('project-memory-deprecate-coding-conventions')
    await act(async () => {
      fireEvent.click(deprecateBtn)
    })
    expect(await screen.findByText('停用记忆「团队编码规范」？')).toBeInTheDocument()
    expect(screen.queryByText(/coding-conventions/)).toBeNull()
    expect(deprecate).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '返回' }))
    })
    expect(deprecate).not.toHaveBeenCalled()
    expect(screen.queryByTestId('project-danger-zone')).toBeNull()
    const archiveSection = screen.getByTestId('project-archive-section')
    expect(within(archiveSection).getByTestId('project-archive')).toHaveTextContent('归档项目')
    // 「保存」不再和归档并排。
    expect(screen.getByTestId('project-edit-save').parentElement).not.toContainElement(
      screen.getByTestId('project-archive'),
    )
    // T-14:开发者术语不再出现。
    expect(screen.queryByText(/OPENCLAUDE_DEFAULT_WORKSPACE|memory\/\*\.md|version|JSON/)).toBeNull()
    fireEvent.click(screen.getByTestId('project-edit-close'))
    await waitFor(() => expect(screen.queryByTestId('project-edit')).not.toBeInTheDocument())
  })

  test('模板库抽屉有关闭按钮', async () => {
    vi.spyOn(taskboardApi, 'listTemplates').mockResolvedValue([])
    wrap(<TemplateLibrary auth={auth} projectId="p1" />)
    fireEvent.click(screen.getByTestId('template-library-open'))
    expect(await screen.findByTestId('template-library')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('template-library-close'))
    await waitFor(() => expect(screen.queryByTestId('template-library')).not.toBeInTheDocument())
  })
})

describe('T-14 / T-21 成本与周报', () => {
  const report: WeeklyReport = {
    period: {
      week: '2099-W01',
      fromYmd: '2098-12-29',
      toYmd: '2099-01-04',
      fromMs: 1,
      toMs: 2,
      timeZone: 'Asia/Shanghai',
    },
    projectId: 'p1',
    flow: { created: 0, completed: 0, canceled: 0, waitingHuman: 0, blockedNow: 0, statusTransitions: [] },
    stages: [],
    cost: {
      runCount: 0,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      priced: { runCount: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 },
      unpriced: { runCount: 0, tokensIn: 0, tokensOut: 0, costUsd: 0 },
      unknownRunCount: 0,
      coverage: 'full',
    },
    blocked: [],
    failedRuns: [],
  }

  test('周报覆盖到今天时「下一周」禁用；工具栏不再有第二个项目选择器', async () => {
    vi.spyOn(taskboardApi, 'getWeeklyReport').mockResolvedValue(report)
    wrap(<WeeklyReportView auth={auth} projectId="p1" />)
    await waitFor(() => expect(screen.getByTestId('weekly-period')).toHaveTextContent('2099-W01'))
    expect(screen.getByTestId('weekly-next')).toBeDisabled()
    expect(screen.getByTestId('weekly-prev')).toBeEnabled()
    expect(screen.queryByTestId('project-scope-select-work')).not.toBeInTheDocument()
    expect(screen.getByTestId('weekly-report').textContent).not.toMatch(/usage_records/)
  })

  test('成本页首句是用户语言；起止倒置时提示并禁用刷新', async () => {
    const getCost = vi.spyOn(taskboardApi, 'getCostStats').mockResolvedValue({
      from: '2026-09-01',
      to: '2026-09-07',
      timeZone: 'Asia/Shanghai',
      groupBy: 'day',
      totals: report.cost,
      buckets: [],
    })
    wrap(<CostStatsView auth={auth} projectId="p1" />)
    await waitFor(() => expect(getCost).toHaveBeenCalled())
    const root = screen.getByTestId('cost-stats')
    expect(root.textContent).not.toMatch(/tb_project|usage_records/)
    expect(screen.queryByTestId('project-scope-select-work')).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('成本起始日'), { target: { value: '2099-01-02' } })
    fireEvent.change(screen.getByLabelText('成本结束日'), { target: { value: '2099-01-01' } })
    expect(await screen.findByText('起始日不能晚于结束日')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '刷新' })).toBeDisabled()
  })
})

describe("OCV5-1025 我的任务 4 列视觉与结构回归", () => {
  test("桌面端主标题为「我的任务」，顶层 3 分区 underline Tabs，严格 4 列看板，更多菜单无重型工程项", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("min-width"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    try {
      const p1 = project({ id: "p1", key: "OCV5", name: "V5个人版和商业版任务系统" });
      const p2 = project({ id: "p2", key: "DOCS", name: "产品文档站" });
      vi.spyOn(taskboardApi, "listProjects").mockResolvedValue([p1, p2]);
      vi.spyOn(taskboardApi, "listAgents").mockResolvedValue([{ id: "coding-assistant", name: "编码助手" }]);
      const blockedTicket = ticket({ id: "t-blk", status: "blocked", blockedReason: "等待评审" });
      vi.spyOn(taskboardApi, "listTickets").mockResolvedValue({ items: [blockedTicket], total: 1 });
      vi.spyOn(taskboardApi, "getProjectBoard").mockResolvedValue({
        project: p1,
        pipeline,
        ticketType: "bug",
        columns: [{ stage: stage(), tickets: [] }],
        inbox: [],
        backlog: { tickets: [] },
      });
      renderBoard();

      expect(await screen.findByRole("heading", { name: "我的任务" })).toBeInTheDocument();

      const select = await screen.findByTestId("taskboard-project-select");
      fireEvent.click(select);
      expect([...document.querySelectorAll('[role="option"]')].map((o) => o.textContent)).toEqual([
        "V5个人版和商业版任务系统",
        "产品文档站",
      ]);
      fireEvent.keyDown(select, { key: "Escape" });

      // 顶栏克制干净：有新建任务、更多菜单，无流水线/护栏按钮
      const toolbar = screen.getByTestId("taskboard-responsive-toolbar");
      expect(within(toolbar).queryByTestId("stage-settings-open")).toBeNull();
      expect(within(toolbar).queryByTestId("board-settings-open")).toBeNull();
      expect(within(toolbar).getByTestId("ticket-create-toggle")).toBeInTheDocument();
      expect(within(toolbar).getByTestId("taskboard-config-menu")).toBeInTheDocument();

      // 一级 3 分区页签采用统一 underline 变体
      const tablist = screen.getByRole("tablist", { name: "我的任务分区" });
      expect(tablist).toHaveAttribute("data-tabs-variant", "underline");

      // 严格 4 列：待开始 / 排队中 / 运行中 / 已完成，blocked 归入排队中带暂缓提示
      const queuedCol = await screen.findByTestId("taskboard-col-queued");
      expect(screen.getByTestId("taskboard-col-todo").className).not.toMatch(/\bborder-dashed\b/);
      const card = within(queuedCol).getByTestId("ticket-card");
      expect(card.className).toMatch(/\bshrink-0\b/);
      expect(within(card).getByTestId("ticket-paused-hint")).toHaveTextContent("暂缓中 · 等待评审");

      // 打开 ⋯ 更多菜单，包含视图切换、项目管理以及收口在分组下的高级设置与统计周报入口
      await openConfigMenu();
      expect(await screen.findByTestId("taskboard-layout-toggle")).toHaveTextContent("切换为列表视图");
      expect(screen.getByTestId("project-edit-open")).toHaveTextContent("项目管理");
      expect(screen.getByTestId("project-create-open")).toHaveTextContent("新建项目");
      expect(screen.getByTestId("taskboard-stage-settings-open")).toHaveTextContent("执行阶段");
      expect(screen.getByTestId("taskboard-board-settings-open")).toHaveTextContent("护栏与限额");
      expect(screen.getByTestId("taskboard-template-library-open")).toHaveTextContent("模板库");
      expect(screen.getByTestId("taskboard-cost-stats-open")).toHaveTextContent("费用统计");
      expect(screen.getByTestId("taskboard-weekly-report-open")).toHaveTextContent("每周汇总");
      expect(screen.queryByTestId("stage-settings-open")).toBeNull();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});

describe("Wave 2B P1-1 / P1-2 / P1-6 回归", () => {
  test("P1-1: ⋯ 菜单可打开高级设置抽屉并切换至费用统计/每周汇总；TicketDrawer 在 needsSetup 时无论是否传 onConfigureStage 均展示中文诊断提示", async () => {
    const unconfiguredStage = stage({ id: "s-no-agent", name: "智能分析", kind: "ai", agentId: null });
    const t = ticket({ id: "t-need-setup", identifier: "OCV5-77", status: "ready", stageId: unconfiguredStage.id });
    stubBoard({ columns: [{ stage: unconfiguredStage, tickets: [t] }] });
    vi.spyOn(taskboardApi, "getTicketDetail").mockResolvedValue({
      ticket: t,
      stage: unconfiguredStage,
      execution: null,
    });
    vi.spyOn(taskboardApi, "listTimeline").mockResolvedValue([]);
    vi.spyOn(taskboardApi, "listPipelines").mockResolvedValue([pipeline]);
    vi.spyOn(taskboardApi, "listStages").mockResolvedValue([unconfiguredStage]);
    vi.spyOn(taskboardApi, "getSettings").mockResolvedValue({
      maxConcurrentRuns: 2,
      maxRunsPerDay: 200,
      maxCostPerDayUsd: null,
      quietHoursStart: 23,
      quietHoursEnd: 8,
      circuitBreakerThreshold: 3,
      maxStageLoops: 5,
      maxRunsPerTick: 2,
      patrolPaused: false,
      usage: {
        activeRuns: 0,
        runsToday: 0,
        costTodayUsd: 0,
        unpricedRunsToday: 0,
      },
    });
    vi.spyOn(taskboardApi, "listTemplates").mockResolvedValue([]);

    const onViewChange = vi.fn();
    renderBoard({ ticketId: "OCV5-77", onViewChange });

    // TicketDrawer 从 TaskboardView 获得 onConfigureStage，展示诊断提示并可直达执行阶段设置
    const notice = await screen.findByTestId("ticket-needs-setup-notice");
    expect(notice).toHaveTextContent("尚未配置执行助手");
    expect(notice).toHaveTextContent("智能分析");
    fireEvent.click(within(notice).getByTestId("ticket-configure-execution"));
    expect(await screen.findByTestId("stage-settings")).toBeInTheDocument();

    // ⋯ 菜单切换费用统计
    await openConfigMenu();
    fireEvent.click(await screen.findByTestId("taskboard-cost-stats-open"));
    expect(onViewChange).toHaveBeenCalledWith("cost");

    // 单独挂载 TicketDrawer 且不传 onConfigureStage 时，仍清晰展示诊断提示而非静默隐藏
    cleanup();
    wrap(
      <TicketDrawer
        auth={auth}
        ticket={t}
        ticketRef={t.identifier}
        open
        desktop
        agents={[]}
        stages={[unconfiguredStage]}
        sessionIds={[]}
        onClose={() => {}}
        onReconcile={() => {}}
        onTicketUpdated={() => {}}
      />,
    );
    const standaloneNotice = await screen.findByTestId("ticket-needs-setup-notice");
    expect(standaloneNotice).toHaveTextContent("尚未配置执行助手");
    expect(standaloneNotice).toHaveTextContent("··· → 高级设置 → 执行阶段");
    expect(within(standaloneNotice).queryByTestId("ticket-configure-execution")).toBeNull();
  });

  test("P1-2 & P1-6: 列表视图默认隐藏类型列、统一自然语言标签，并支持全选/多选吸底批量操作与运行中任务安全跳过", async () => {
    const origMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes("min-width"),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }));
    try {
      const tBacklog = ticket({ id: "t-b1", identifier: "OCV5-1", title: "待开始任务", status: "backlog", priority: "P0" });
      const tReady = ticket({ id: "t-r1", identifier: "OCV5-2", title: "排队中任务", status: "ready", priority: "P1" });
      const tRunning = ticket({ id: "t-run", identifier: "OCV5-3", title: "运行中任务", status: "running", priority: "P2" });
      stubBoard({
        columns: [{ stage: stage(), tickets: [tBacklog, tReady, tRunning] }],
      });
      vi.spyOn(taskboardApi, "listTickets").mockResolvedValue({
        items: [tBacklog, tReady, tRunning],
        total: 3,
      });
      const doneSpy = vi.spyOn(taskboardApi, "done").mockImplementation(async (_a, id) => ({
        ok: true,
        ticket: { ...(id === "t-b1" ? tBacklog : tReady), status: "done", version: 2 },
      }));

      renderBoard({ view: "list" });

      expect(await screen.findByText("待开始任务")).toBeInTheDocument();
      // 默认隐藏研发「类型」列，且状态/优先级均为自然语言
      const table = screen.getByRole("table");
      // OCV5-1095: 窄桌面表格需由 overflow-x-auto 包裹并保留外层 oc-surface-card 圆角裁切
      expect(table.parentElement).toHaveClass("overflow-x-auto");
      expect(table.parentElement?.parentElement).toHaveClass("oc-surface-card", "overflow-hidden", "rounded-xl");
      expect(within(table).queryByRole("columnheader", { name: "类型" })).toBeNull();
      expect(within(table).getByText("紧急")).toBeInTheDocument();
      expect(within(table).getByText("高优")).toBeInTheDocument();
      expect(within(table).getByText("待开始")).toBeInTheDocument();
      expect(within(table).getByText("排队中")).toBeInTheDocument();
      expect(within(table).getByText("运行中")).toBeInTheDocument();

      // 全选当前页 → 吸底批量操作栏出现
      fireEvent.click(screen.getByTestId("ticket-list-select-all"));
      const batchBar = await screen.findByTestId("ticket-list-batch-bar");
      expect(batchBar).toHaveTextContent("已选 3 条任务");

      // 批量标记完成 → 因包含运行中任务，弹出安全提示并确认后跳过运行中任务
      fireEvent.click(within(batchBar).getByTestId("ticket-batch-done"));
      expect(await screen.findByText(/将跳过 1 条运行中任务/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "继续标记完成" }));

      await waitFor(() => expect(doneSpy).toHaveBeenCalledTimes(2));
      expect(doneSpy).toHaveBeenCalledWith(auth, "t-b1", tBacklog.version);
      expect(doneSpy).toHaveBeenCalledWith(auth, "t-r1", tReady.version);
      expect(await screen.findByText(/已批量标记完成 2 条任务，跳过 1 条（含 1 条运行中）/)).toBeInTheDocument();
    } finally {
      window.matchMedia = origMatchMedia;
    }
  });
});
