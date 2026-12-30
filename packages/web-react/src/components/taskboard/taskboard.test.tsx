import '@testing-library/jest-dom/vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { workspaceWantPath } from '../../hooks/useAppRoute'
import { ApiError, api } from '../../lib/api'
import { createMemoryAuthSession } from '../../lib/authSession'
import { setDeveloperModeEnabled } from '../../lib/developerMode'
import {
  ACTIVE_LIST_STATUSES,
  LAST_PROJECT_STORAGE_KEY,
  type PipelineStage,
  type Project,
  TICKET_TYPE_LABEL,
  TICKET_TYPE_TONE,
  type Ticket,
  type TicketActivity,
  type TicketComment,
  type TicketRun,
  collectInboxTickets,
  isConcurrencyFull,
  isForbidden,
  isLeaseHeld,
  isLongComment,
  isVersionConflict,
  mergeTimelineSources,
  partitionTimeline,
  pickInitialProject,
  resolveOriginSessionId,
  sessionIdFromOriginKey,
  skipReasonLabel,
  sortTimelineAsc,
  taskboardApi,
  taskboardErrorMessage,
} from '../../lib/taskboard'
import { ToastProvider, TooltipProvider } from '../ui'
import { BoardSettingsPanel } from './BoardSettingsPanel'
import { StageSettings } from './StageSettings'
import { TaskboardView } from './TaskboardView'
import { TicketCard, ticketPriorityTone, ticketTypeIconClass } from './TicketCard'
import { TicketDrawer } from './TicketDrawer'
import { TicketListView } from './TicketListView'
import { useTaskboard } from './useTaskboard'
import { loadBeforeAll } from '../../test/moduleLoad'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
  localStorage.removeItem(LAST_PROJECT_STORAGE_KEY)
  history.replaceState({}, '', '/')
})

// MarkdownImpl 是 React.lazy 的重 chunk。首次 transform/import 会耗尽 RTL 统一的 5s
// 查询窗口，findBy* 只等到纯文本占位。先显式等模块就绪，再让查询只等 React 提交 DOM。
loadBeforeAll(() => import('../MarkdownImpl'))

const auth = createMemoryAuthSession(() => {}, 'tok-board')

function jsonErr(status: number, error: string, code?: string) {
  return {
    ok: false,
    status,
    headers: { get: (h: string) => (h === 'x-request-id' ? 'req-board' : null) },
    json: async () => (code ? { error, code } : { error }),
  }
}

function ok(body: unknown, status = 200) {
  return {
    ok: true,
    status,
    headers: { get: () => null },
    json: async () => body,
  }
}

function sampleTicket(over: Partial<Ticket> = {}): Ticket {
  return {
    id: 't1',
    identifier: 'OCV5-42',
    projectId: 'p1',
    type: 'bug',
    title: '登录 500',
    body: '复现步骤',
    status: 'waiting_human',
    stageId: 's1',
    pipelineId: 'pipe1',
    priority: 'P0',
    severity: 'major',
    labels: ['auth'],
    assignee: 'agent:coding-assistant',
    reporter: 'user:default',
    source: 'manual',
    originSessionKey: null,
    dueDate: null,
    startDate: null,
    version: 3,
    blockedReason: null,
    stageLoopCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    closedAt: null,
    approvedBy: null,
    approvedAt: null,
    ...over,
  }
}

describe('workspaceWantPath', () => {
  test('board 工作区无论是否有会话都产出 /board', () => {
    expect(workspaceWantPath('board', 'sess-1', false)).toBe('/board')
    expect(workspaceWantPath('board', undefined, false)).toBe('/board')
    expect(workspaceWantPath('board', 'draft', true)).toBe('/board')
  })

  test('chat 工作区保持会话路径语义', () => {
    expect(workspaceWantPath('chat', 'sess-1', false)).toBe('/s/sess-1')
    expect(workspaceWantPath('chat', 'draft', true)).toBe('/')
    expect(workspaceWantPath('chat', undefined, false)).toBe('/')
  })
})

describe('任务列表移动端布局', () => {
  test('默认用卡片展示并收起高级筛选，可一键清除但保留搜索词（清除回到默认在途）', () => {
    const onQueryChange = vi.fn()
    render(
      <TooltipProvider>
        <TicketListView
          tickets={[sampleTicket()]}
          query={{ q: '登录', type: 'bug', priority: 'P0', status: ACTIVE_LIST_STATUSES }}
          onQueryChange={onQueryChange}
          onOpenTicket={() => {}}
        />
      </TooltipProvider>,
    )

    expect(screen.getByTestId('ticket-list-cards')).toBeInTheDocument()
    expect(screen.queryByTestId('ticket-list-advanced-filters')).not.toBeInTheDocument()

    // 默认的「在途」状态不算用户加的筛选,只数 type + priority。
    fireEvent.click(screen.getByRole('button', { name: '筛选 2' }))
    expect(screen.getByTestId('ticket-list-advanced-filters')).toBeInTheDocument()
    expect(screen.getByLabelText('按优先级筛选')).toHaveTextContent('紧急')

    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }))
    expect(onQueryChange).toHaveBeenCalledWith({ q: '登录', status: ACTIVE_LIST_STATUSES })
  })
})

describe('taskboard 错误码映射', () => {
  test('409 / version_conflict 给出刷新提示', () => {
    const err = new ApiError({
      status: 409,
      message: 'version conflict',
      code: 'version_conflict',
    })
    expect(isVersionConflict(err)).toBe(true)
    expect(taskboardErrorMessage(err, '更新单据失败')).toBe('单据已被其他人更新，已刷新最新内容')
  })

  test('423 / lease_held 给出占用提示', () => {
    const err = new ApiError({
      status: 423,
      message: 'lease held',
      body: { error: 'lease held', code: 'lease_held' },
    })
    expect(isLeaseHeld(err)).toBe(true)
    expect(taskboardErrorMessage(err, '更新单据失败')).toBe('该单据正在执行中，请稍后再试')
  })

  test('403 / forbidden 给出越权提示', () => {
    const err = new ApiError({ status: 403, message: 'forbidden', code: 'forbidden' })
    expect(isForbidden(err)).toBe(true)
    expect(taskboardErrorMessage(err, '更新单据失败')).toBe('当前身份无权执行此操作')
  })

  test('API 客户端把 gateway 409 信封映射成版本冲突', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonErr(409, 'version conflict', 'version_conflict'),
      ) as unknown as typeof fetch,
    )
    await expect(
      taskboardApi.patchTicket(auth, 'OCV5-42', { expectedVersion: 1, title: 'x' }),
    ).rejects.toSatisfy(
      (e) =>
        isVersionConflict(e) && taskboardErrorMessage(e, '改单失败').includes('已被其他人更新'),
    )
  })

  test('API 客户端把 423 映射成 lease 占用', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonErr(423, 'lease held', 'lease_held')) as unknown as typeof fetch,
    )
    await expect(taskboardApi.ready(auth, 'OCV5-42', 3)).rejects.toSatisfy((e) => isLeaseHeld(e))
  })

  test('API 客户端把 403 映射成越权', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonErr(403, 'forbidden', 'forbidden')) as unknown as typeof fetch,
    )
    await expect(taskboardApi.done(auth, 'OCV5-42', 3)).rejects.toSatisfy((e) => isForbidden(e))
  })

  test('GET /tickets 带筛选 query', async () => {
    const fetchMock = vi.fn(async () => ok({ items: [], total: 0 }))
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    await taskboardApi.listTickets(auth, { status: 'waiting_human', type: 'bug', limit: 50 })
    expect(fetchMock).toHaveBeenCalled()
    const calledUrl = String((fetchMock.mock.calls as unknown as [string][])[0]?.[0])
    expect(calledUrl).toBe('/api/board/tickets?status=waiting_human&type=bug&limit=50')
  })
})

describe('TicketCard 类型 / 优先级映射', () => {
  test('问题单红、需求单蓝、调研单紫、杂务单灰，优先级 tone 对齐', () => {
    expect(TICKET_TYPE_LABEL.bug).toBe('问题单')
    expect(TICKET_TYPE_LABEL.feature).toBe('需求单')
    expect(TICKET_TYPE_LABEL.spike).toBe('调研单')
    expect(TICKET_TYPE_LABEL.chore).toBe('杂务单')
    expect(TICKET_TYPE_TONE.bug).toBe('danger')
    expect(TICKET_TYPE_TONE.feature).toBe('info')
    expect(TICKET_TYPE_TONE.spike).toBe('accent')
    expect(TICKET_TYPE_TONE.chore).toBe('neutral')
    expect(ticketTypeIconClass('bug')).toContain('text-danger')
    expect(ticketTypeIconClass('feature')).toContain('text-info')
    expect(ticketTypeIconClass('spike')).toContain('text-accent')
    expect(ticketTypeIconClass('chore')).toContain('text-faint')
    expect(ticketPriorityTone('P0')).toBe('danger')
    expect(ticketPriorityTone('P1')).toBe('warning')
    expect(ticketPriorityTone('P2')).toBe('info')
    expect(ticketPriorityTone('P3')).toBe('neutral')
  })

  test('卡片渲染 identifier、白话优先级、绑定 agent 与暂缓角标，仅开发者模式展示研发类型与 P0–P3 代码', () => {
    setDeveloperModeEnabled(false)
    render(
      <ToastProvider>
        <TooltipProvider>
          <TicketCard
            ticket={sampleTicket({
              type: 'feature',
              priority: 'P1',
              status: 'blocked',
              blockedReason: '被 OCV5-7 挡住',
              assignee: 'agent:research',
            })}
          />
        </TooltipProvider>
      </ToastProvider>,
    )
    expect(screen.getByText('OCV5-42')).toBeInTheDocument()
    expect(screen.getByText('登录 500')).toHaveAttribute('title', '登录 500')
    expect(screen.queryByText('需求单')).not.toBeInTheDocument()
    expect(screen.getByText('高优')).toBeInTheDocument()
    expect(screen.queryByText('P1')).not.toBeInTheDocument()
    expect(screen.getByText('research')).toHaveAttribute('title', 'research')
    expect(screen.getAllByText('暂缓中')).toHaveLength(1)

    cleanup()
    setDeveloperModeEnabled(true)
    render(
      <ToastProvider>
        <TooltipProvider>
          <TicketCard
            ticket={sampleTicket({
              type: 'feature',
              priority: 'P1',
              status: 'blocked',
              blockedReason: '被 OCV5-7 挡住',
              assignee: 'agent:research',
            })}
          />
        </TooltipProvider>
      </ToastProvider>,
    )
    expect(screen.getByText('需求单')).toBeInTheDocument()
    expect(screen.getByText('高优 (P1)')).toBeInTheDocument()
    expect(screen.getByTitle('需求单')).toHaveAttribute('aria-hidden', 'true')
    setDeveloperModeEnabled(false)
  })

  test('取消卡降透明并划线标题', () => {
    render(
      <ToastProvider>
        <TooltipProvider>
          <TicketCard ticket={sampleTicket({ status: 'canceled', title: '已取消的空单' })} />
        </TooltipProvider>
      </ToastProvider>,
    )
    const card = screen.getByTestId('ticket-card')
    expect(card.className).toMatch(/opacity-75/)
    expect(screen.getByText('已取消的空单').className).toMatch(/line-through/)
  })

  test('批准后的卡片显示批准人', () => {
    render(
      <ToastProvider>
        <TooltipProvider>
          <TicketCard
            ticket={sampleTicket({
              status: 'ready',
              approvedBy: 'agent:main',
              approvedAt: 1,
            })}
          />
        </TooltipProvider>
      </ToastProvider>,
    )
    expect(screen.getByTestId('ticket-approver')).toHaveTextContent('批准人 main')
  })
})

function BoardHarness() {
  const tb = useTaskboard(auth, true, null, 'p1')
  const ticket = tb.tickets?.[0]
  return (
    <div>
      <span>
        {ticket ? `${ticket.identifier}:${ticket.status}` : tb.loading ? 'loading' : 'empty'}
      </span>
      {ticket && (
        <button type="button" onClick={() => void tb.runAction(ticket, { kind: 'approve' })}>
          通过
        </button>
      )}
    </div>
  )
}

describe('useTaskboard 乐观更新', () => {
  test('409 版本冲突回滚并重新拉取，不留下乐观状态', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const waiting = sampleTicket({ status: 'waiting_human', version: 3 })
    const refreshed = sampleTicket({ status: 'waiting_human', version: 4, title: '已被别人改' })
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([
      {
        id: 'p1',
        key: 'OCV5',
        name: 'V5',
        description: null,
        workspace: null,
        labels: [],
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    const listTickets = vi
      .spyOn(taskboardApi, 'listTickets')
      .mockResolvedValueOnce({ items: [waiting], total: 1 })
      .mockResolvedValue({ items: [refreshed], total: 1 })
    vi.spyOn(taskboardApi, 'listAgents').mockResolvedValue([])
    vi.spyOn(taskboardApi, 'getProjectBoard').mockResolvedValue({
      project: {
        id: 'p1',
        key: 'OCV5',
        name: 'V5',
        description: null,
        workspace: null,
        labels: [],
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
      pipeline: {
        id: 'pipe1',
        projectId: 'p1',
        name: 'bug',
        ticketType: 'bug',
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
      ticketType: 'bug',
      columns: [],
      backlog: { tickets: [] },
      inbox: [waiting],
    })
    vi.spyOn(taskboardApi, 'approve').mockRejectedValue(
      new ApiError({ status: 409, message: 'version conflict', code: 'version_conflict' }),
    )

    render(
      <ToastProvider>
        <BoardHarness />
      </ToastProvider>,
    )
    expect(await screen.findByText('OCV5-42:waiting_human')).toBeInTheDocument()

    await act(async () => {
      screen.getByRole('button', { name: '通过' }).click()
    })

    await waitFor(() => {
      expect(listTickets.mock.calls.length).toBeGreaterThan(1)
    })
    expect(screen.getByText('OCV5-42:waiting_human')).toBeInTheDocument()
    expect(screen.queryByText('OCV5-42:ready')).not.toBeInTheDocument()
    expect(screen.getByText('单据已被其他人更新，已刷新最新内容')).toBeInTheDocument()
  })
})

function sampleStage(over: Partial<PipelineStage> = {}): PipelineStage {
  return {
    id: 's1',
    pipelineId: 'pipe1',
    ordinal: 0,
    name: '实现',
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
    requireHumanAck: true,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function sampleRun(over: Partial<TicketRun> = {}): TicketRun {
  return {
    id: 'r1',
    ticketId: 't1',
    stageId: 's1',
    agentId: 'coding-assistant',
    trigger: 'manual',
    sessionKey: 'agent:coding-assistant:taskboard:t1:s1:r1',
    status: 'skipped',
    skipReason: 'concurrency_full',
    leaseOwner: null,
    leaseExpiresAt: null,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    tokensIn: null,
    tokensOut: null,
    costUsd: null,
    summary: null,
    outputMd: null,
    error: null,
    createdAt: 1_700_000_200_000,
    ...over,
  }
}

function sampleComment(over: Partial<TicketComment> = {}): TicketComment {
  return {
    id: 'c1',
    ticketId: 't1',
    authorKind: 'human',
    author: 'user:default',
    body: '可以合',
    runId: null,
    createdAt: 1_700_000_300_000,
    ...over,
  }
}

function sampleActivity(over: Partial<TicketActivity> = {}): TicketActivity {
  return {
    id: 'a1',
    ticketId: 't1',
    actor: 'human',
    actorId: 'user:default',
    action: 'status_changed',
    field: 'status',
    fromValue: 'backlog',
    toValue: 'ready',
    createdAt: 1_700_000_100_000,
    ...over,
  }
}

function sampleSettings() {
  return {
    maxConcurrentRuns: 2,
    maxRunsPerDay: 200,
    maxCostPerDayUsd: null as number | null,
    quietHoursStart: 23,
    quietHoursEnd: 8,
    circuitBreakerThreshold: 3,
    maxStageLoops: 5,
    maxRunsPerTick: 2,
    patrolPaused: false,
    usage: { runsToday: 3, costTodayUsd: 0.12, activeRuns: 0 },
  }
}

function mockDrawerApis(ticket: Ticket, runs: TicketRun[] = []) {
  vi.spyOn(taskboardApi, 'getTicketDetail').mockResolvedValue({
    ticket,
    pipeline: null,
    stage: sampleStage(),
  })
  vi.spyOn(taskboardApi, 'listRuns').mockResolvedValue({ items: runs, total: runs.length })
  vi.spyOn(taskboardApi, 'listTimeline').mockResolvedValue(
    mergeTimelineSources({
      runs,
      comments: [sampleComment()],
      activities: [sampleActivity()],
    }),
  )
}

function renderDrawer(ticket: Ticket, over: Partial<ComponentProps<typeof TicketDrawer>> = {}) {
  const onOpenSession = vi.fn()
  const view = render(
    <ToastProvider>
      <TooltipProvider>
        <TicketDrawer
          auth={auth}
          ticket={ticket}
          ticketRef={ticket.identifier}
          open
          desktop
          agents={[{ id: 'coding-assistant', name: '编码助手' }]}
          stages={[sampleStage()]}
          sessionIds={[]}
          onClose={() => {}}
          onReconcile={() => {}}
          onTicketUpdated={() => {}}
          onOpenSession={onOpenSession}
          {...over}
        />
      </TooltipProvider>
    </ToastProvider>,
  )
  return { ...view, onOpenSession }
}

describe('originSessionKey 映射', () => {
  test('webchat key 抽出 peerId，且绝不带冒号', () => {
    expect(sessionIdFromOriginKey('agent:main:webchat:dm:webabc12345')).toBe('webabc12345')
    expect(sessionIdFromOriginKey('agent:main:taskboard:t1:s1:r1')).toBeNull()
    expect(sessionIdFromOriginKey('agent:main:webchat:dm:webabc12345')?.includes(':')).toBe(false)
  })

  test('只在侧栏会话列表命中时才返回 id', () => {
    expect(
      resolveOriginSessionId('agent:main:webchat:dm:webabc12345', ['webabc12345', 'other']),
    ).toBe('webabc12345')
    expect(resolveOriginSessionId('agent:main:webchat:dm:webabc12345', ['other'])).toBeNull()
    expect(resolveOriginSessionId('agent:main:taskboard:t1:s1:r1', ['t1'])).toBeNull()
  })
})

describe('429 concurrency_full 与 settings 客户端', () => {
  test('429 / concurrency_full 给出并发满中文提示', () => {
    const err = new ApiError({
      status: 429,
      message: 'taskboard concurrency full',
      code: 'concurrency_full',
    })
    expect(isConcurrencyFull(err)).toBe(true)
    expect(taskboardErrorMessage(err, '启动巡检失败')).toBe('巡检并发已满，请稍后再试')
    expect(skipReasonLabel('concurrency_full')).toBe('巡检并发已满')
  })

  test('GET/PATCH /api/board/settings', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url) === '/api/board/settings' && (!init || init.method === undefined)) {
        return ok(sampleSettings())
      }
      return ok({ ok: true, ...sampleSettings(), patrolPaused: true })
    })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    const got = await taskboardApi.getSettings(auth)
    expect(got.maxConcurrentRuns).toBe(2)
    expect(got.usage.runsToday).toBe(3)
    await taskboardApi.patchSettings(auth, { patrolPaused: true })
    const patchCall = (fetchMock.mock.calls as unknown as [string, RequestInit][]).find(
      (c) => c[1]?.method === 'PATCH',
    )
    expect(patchCall?.[0]).toBe('/api/board/settings')
  })
})

describe('时间线合并', () => {
  test('activity + run + comment 按时间正序', () => {
    const items = mergeTimelineSources({
      activities: [sampleActivity({ createdAt: 10 })],
      runs: [sampleRun({ createdAt: 30 })],
      comments: [sampleComment({ createdAt: 20 })],
    })
    expect(items.map((i) => i.kind)).toEqual(['activity', 'comment', 'run'])
    expect(sortTimelineAsc(items).map((i) => i.kind)).toEqual(['activity', 'comment', 'run'])
  })

  test('讨论与系统活动分流，长评论可识别', () => {
    const items = mergeTimelineSources({
      activities: [sampleActivity({ createdAt: 10 })],
      runs: [sampleRun({ createdAt: 30 })],
      comments: [sampleComment({ createdAt: 20, body: '短评' })],
    })
    const { discussion, system } = partitionTimeline(items)
    expect(discussion.map((i) => i.kind)).toEqual(['comment'])
    expect(system.map((i) => i.kind)).toEqual(['activity', 'run'])
    expect(isLongComment('短评')).toBe(false)
    expect(isLongComment('x'.repeat(300))).toBe(true)
  })
})

describe('TicketDrawer 详情', () => {
  test.each([true, false])('重跑成功后不再把旧停止原因显示为当前受阻 desktop=%s', async (desktop) => {
    const ticket = sampleTicket({ status: 'waiting_human', blockedReason: '用户停止本次执行' })
    const stopped = sampleRun({
      id: 'stopped-old',
      status: 'failed',
      skipReason: null,
      error: 'USER_CANCELLED: 本轮已由用户停止。',
      outputMd: 'EARLIER PAID OUTPUT',
    })
    const completed = sampleRun({
      id: 'retry-new',
      status: 'succeeded',
      skipReason: null,
      outputMd: 'LATEST RETRY RESULT',
      createdAt: stopped.createdAt + 1000,
    })
    mockDrawerApis(ticket, [stopped, completed])
    renderDrawer(ticket, { desktop })
    expect(await screen.findByText('LATEST RETRY RESULT')).toBeInTheDocument()
    expect(screen.queryByText('受阻：用户停止本次执行')).not.toBeInTheDocument()
    expect(screen.getByText('EARLIER PAID OUTPUT')).toBeInTheDocument()
    expect(screen.getByText('本次执行已停止，已保留生成内容和已发生用量。')).toBeInTheDocument()
  })

  test('自动任务将同一异常写入摘要、评论和暂缓原因时不向用户重复展示内部错误', async () => {
    const error = 'DELEGATE_FAILED: USER_CANCELLED: /srv/worker'
    const ticket = sampleTicket({ status: 'blocked', blockedReason: error })
    const failed = sampleRun({ status: 'failed', skipReason: null, error, summary: error })
    mockDrawerApis(ticket, [failed])
    vi.mocked(taskboardApi.listTimeline).mockResolvedValue(
      mergeTimelineSources({
        runs: [failed],
        comments: [
          sampleComment({ authorKind: 'agent', runId: failed.id, body: error }),
          sampleComment({ id: 'human', body: '请解释 DELEGATE_FAILED' }),
        ],
        activities: [],
      }),
    )
    renderDrawer(ticket)
    expect(await screen.findByText('请解释 DELEGATE_FAILED')).toBeInTheDocument()
    expect(document.body).toHaveTextContent('执行失败，请查看任务进度。')
    expect(document.body).toHaveTextContent('暂缓原因：执行遇到问题')
    expect(document.body).not.toHaveTextContent(/USER_CANCELLED|已停止|srv\/worker/)
  })

  test('当前仍受阻时保留原因提示', async () => {
    const ticket = sampleTicket({ status: 'blocked', blockedReason: '用户停止本次执行' })
    mockDrawerApis(ticket)
    renderDrawer(ticket)
    expect(await screen.findByText('暂缓原因：用户停止本次执行')).toBeInTheDocument()
  })

  test('来源会话：列表命中才打开，传入的是 Session.id 而不是 sessionKey', async () => {
    const ticket = sampleTicket({
      originSessionKey: 'agent:main:webchat:dm:webabc12345',
    })
    mockDrawerApis(ticket)
    const { onOpenSession } = renderDrawer(ticket, { sessionIds: ['webabc12345'] })
    const btn = await screen.findByTestId('ticket-drawer-origin-session')
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(onOpenSession).toHaveBeenCalledTimes(1)
    expect(onOpenSession).toHaveBeenCalledWith('webabc12345')
    expect(String(onOpenSession.mock.calls[0]?.[0])).not.toContain(':')
  })

  test('来源会话：列表找不到则按钮真正禁用，并用 title 给出中文说明', async () => {
    const ticket = sampleTicket({
      originSessionKey: 'agent:main:webchat:dm:webabc12345',
    })
    mockDrawerApis(ticket)
    const { onOpenSession } = renderDrawer(ticket, { sessionIds: [] })
    const btn = await screen.findByTestId('ticket-drawer-origin-session')
    // 审计 T-29:不再是半透明还能点、点了才 toast。
    expect(btn).toBeDisabled()
    expect(btn).toHaveAttribute('title', '来源会话不在当前列表中，可能已删除或不是网页对话')
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(onOpenSession).not.toHaveBeenCalled()
  })

  test('巡检 sessionKey 不能当来源会话 id', async () => {
    const ticket = sampleTicket({
      originSessionKey: 'agent:main:taskboard:t1:s1:r1',
    })
    mockDrawerApis(ticket)
    const { onOpenSession } = renderDrawer(ticket, { sessionIds: ['t1', 'r1'] })
    const btn = await screen.findByTestId('ticket-drawer-origin-session')
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(onOpenSession).not.toHaveBeenCalled()
  })

  test('评论失败回滚乐观条目', async () => {
    const ticket = sampleTicket()
    mockDrawerApis(ticket)
    vi.spyOn(taskboardApi, 'comment').mockRejectedValue(
      new ApiError({ status: 500, message: 'internal error' }),
    )
    renderDrawer(ticket)
    await screen.findByTestId('ticket-drawer-comment')
    fireEvent.change(screen.getByTestId('ticket-drawer-comment'), {
      target: { value: '先别合' },
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId('ticket-drawer-comment-submit'))
    })
    await waitFor(() => {
      expect(screen.getByText('发表评论失败')).toBeInTheDocument()
    })
    // 评论输入区现在位于讨论列表之后、同在时间线容器里(审计 T-18 ①),只看已渲染的条目。
    const items = screen.queryAllByTestId('ticket-timeline-item')
    expect(items.some((el) => el.textContent?.includes('先别合'))).toBe(false)
    expect((screen.getByTestId('ticket-drawer-comment') as HTMLTextAreaElement).value).toBe(
      '先别合',
    )
  })

  test('评论、审批和执行记录在同一条时间线上，可按类型筛选', async () => {
    const ticket = sampleTicket()
    mockDrawerApis(ticket)
    vi.spyOn(taskboardApi, 'listTimeline').mockResolvedValue(
      mergeTimelineSources({
        runs: [sampleRun({ createdAt: 30 })],
        comments: [sampleComment({ createdAt: 20, author: 'agent:main', body: '改了 **X**' })],
        activities: [
          sampleActivity({ createdAt: 10, action: 'ticket_approved', actorId: 'user:default' }),
        ],
      }),
    )
    renderDrawer(ticket)
    expect(await screen.findByTestId('ticket-timeline')).toBeInTheDocument()
    // Markdown 评论块在 listTimeline 落定后才挂上，同步 getBy 会在 CI 负载下偶发 miss。
    expect((await screen.findByTestId('ticket-comment-md')).textContent).toMatch(/改了/)
    expect(screen.getByTestId('ticket-run-detail')).toBeInTheDocument()
    expect(screen.getByText(/将任务加入排队/)).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByTestId('ticket-timeline-filter-comment'))
    })
    expect(screen.queryByTestId('ticket-run-detail')).not.toBeInTheDocument()
    expect(screen.getByTestId('ticket-comment-md')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByTestId('ticket-timeline-jump'))
    })
    expect(screen.getByTestId('ticket-drawer-comment')).toBeInTheDocument()
  })

  test('正文与评论按 Markdown 渲染', async () => {
    const ticket = sampleTicket({
      body: '## 验收\n\n- **粗体**\n- `code`',
    })
    mockDrawerApis(ticket)
    vi.spyOn(taskboardApi, 'listTimeline').mockResolvedValue(
      mergeTimelineSources({
        runs: [],
        comments: [sampleComment({ body: '改了 **X**；用 `Y` 验证' })],
        activities: [],
      }),
    )
    renderDrawer(ticket)
    const body = await screen.findByTestId('ticket-body-md')
    await waitFor(() => {
      expect(body.querySelector('h2, strong, code')).not.toBeNull()
    })
    const comment = await screen.findByTestId('ticket-comment-md')
    await waitFor(() => {
      expect(comment.querySelector('strong, code')).not.toBeNull()
    })
  })

  test('改需求 409 冲突提示后强制对账', async () => {
    const ticket = sampleTicket({ version: 3 })
    mockDrawerApis(ticket)
    const reconcile = vi.fn()
    vi.spyOn(taskboardApi, 'patchTicket').mockRejectedValue(
      new ApiError({ status: 409, message: 'version conflict', code: 'version_conflict' }),
    )
    renderDrawer(ticket, { startEditing: true, onReconcile: reconcile })
    await screen.findByTestId('ticket-drawer-save')
    fireEvent.change(screen.getByLabelText('任务名称'), { target: { value: '新标题' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('ticket-drawer-save'))
    })
    expect(await screen.findByText('单据已被其他人更新，已刷新最新内容')).toBeInTheDocument()
    expect(reconcile).toHaveBeenCalled()
  })

  test('手动巡检 429 concurrency_full 给出中文提示', async () => {
    const ticket = sampleTicket({ status: 'ready' })
    mockDrawerApis(ticket)
    vi.spyOn(taskboardApi, 'patrol').mockRejectedValue(
      new ApiError({
        status: 429,
        message: 'taskboard concurrency full',
        code: 'concurrency_full',
      }),
    )
    renderDrawer(ticket)
    const btn = await screen.findByTestId('ticket-drawer-patrol')
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(await screen.findByText('巡检并发已满，请稍后再试')).toBeInTheDocument()
  })

  test('run 明细把 skipReason 翻成人话，空用量降级', async () => {
    const ticket = sampleTicket()
    const run = sampleRun({ skipReason: 'concurrency_full', durationMs: null, costUsd: null })
    mockDrawerApis(ticket, [run])
    renderDrawer(ticket)
    expect(await screen.findByText('跳过：巡检并发已满')).toBeInTheDocument()
    expect(screen.getByText(/耗时未记录/)).toBeInTheDocument()
    expect(screen.getByText(/用量未记录/)).toBeInTheDocument()
  })

  test('run 明细不把有用量但金额为零展示成免费', async () => {
    const ticket = sampleTicket()
    const run = sampleRun({
      status: 'succeeded',
      skipReason: null,
      durationMs: 1200,
      tokensIn: 10,
      tokensOut: 2,
      costUsd: 0,
      costImprecise: true,
    })
    mockDrawerApis(ticket, [run])
    renderDrawer(ticket)
    expect(await screen.findByText(/有用量但无金额/)).toBeInTheDocument()
    expect(screen.queryByText(/\$0\.0000/)).not.toBeInTheDocument()
  })
})

describe('TaskboardView 来源会话不把 key 当 id', () => {
  test('命中侧栏 id 才回调，回调值不含冒号', async () => {
    const ticket = sampleTicket({
      originSessionKey: 'agent:main:webchat:dm:webabc12345',
    })
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([
      {
        id: 'p1',
        key: 'OCV5',
        name: 'V5',
        description: null,
        workspace: null,
        labels: [],
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ])
    vi.spyOn(taskboardApi, 'listTickets').mockResolvedValue({ items: [ticket], total: 1 })
    vi.spyOn(taskboardApi, 'listAgents').mockResolvedValue([])
    vi.spyOn(taskboardApi, 'getProjectBoard').mockResolvedValue({
      project: {
        id: 'p1',
        key: 'OCV5',
        name: 'V5',
        description: null,
        workspace: null,
        labels: [],
        archivedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
      pipeline: {
        id: 'pipe1',
        projectId: 'p1',
        name: 'bug',
        ticketType: 'bug',
        isDefault: true,
        createdAt: 1,
        updatedAt: 1,
      },
      ticketType: 'bug',
      columns: [],
      inbox: [ticket],
      backlog: { tickets: [] },
    })
    mockDrawerApis(ticket)
    const onOpenSession = vi.fn()
    render(
      <ToastProvider>
        <TooltipProvider>
          <TaskboardView
            auth={auth}
            view="inbox"
            ticketId="OCV5-42"
            onViewChange={() => {}}
            onOpenTicket={() => {}}
            onOpenMobileNav={() => {}}
            onOpenSession={onOpenSession}
            sessionIds={['webabc12345']}
          />
        </TooltipProvider>
      </ToastProvider>,
    )
    const btn = await screen.findByTestId('ticket-drawer-origin-session')
    await act(async () => {
      fireEvent.click(btn)
    })
    expect(onOpenSession).toHaveBeenCalledWith('webabc12345')
    expect(String(onOpenSession.mock.calls[0]?.[0])).not.toMatch(/:/)
  })
})

describe('BoardSettingsPanel', () => {
  const plan = {
    projectId: 'p1', projectKey: 'OLD', projectName: '老项目', stageCount: 10,
    upgradeGlobal: true, revision: 'a'.repeat(64),
  }

  test('长任务设置预览范围清晰，取消不写，确认后同步结果和全局值', async () => {
    vi.spyOn(taskboardApi, 'getSettings').mockResolvedValue(sampleSettings())
    const preview = vi.spyOn(taskboardApi, 'previewLongTaskSettings').mockResolvedValue(plan)
    const apply = vi.spyOn(taskboardApi, 'applyLongTaskSettings').mockResolvedValue({
      ...sampleSettings(), ok: true, maxConcurrentRuns: 3, maxRunsPerTick: 3, longTaskApplied: plan,
    })
    const changed = vi.fn()
    render(
      <ToastProvider><TooltipProvider>
        <BoardSettingsPanel auth={auth} projectId="p1" open hideTrigger onChanged={changed} />
      </TooltipProvider></ToastProvider>,
    )
    const button = await screen.findByRole('button', { name: '应用长任务设置' })
    fireEvent.click(button)
    const body = await screen.findByText(/老项目.*10 个.*8 分钟.*40 分钟/)
    expect(body).toHaveTextContent(/所有项目.*2 调至 3/)
    expect(preview).toHaveBeenCalledWith(auth, 'p1', expect.anything())
    expect(apply).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(button).toBeEnabled())
    expect(apply).not.toHaveBeenCalled()
    fireEvent.click(button)
    fireEvent.click(await screen.findByRole('button', { name: '确认应用' }))
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1))
    expect(apply).toHaveBeenCalledWith(auth, 'p1', plan.revision, expect.anything())
    expect(screen.getByLabelText('同时执行上限')).toHaveValue(3)
    expect(screen.getByLabelText('每轮自动调度最多启动')).toHaveValue(3)
  })

  test('长任务设置仅选定项目可用；草稿阻止覆盖，换项目丢弃迟到预览', async () => {
    vi.spyOn(taskboardApi, 'getSettings').mockResolvedValue(sampleSettings())
    let finish!: (p: typeof plan) => void
    const preview = vi.spyOn(taskboardApi, 'previewLongTaskSettings')
      .mockReturnValue(new Promise(resolve => { finish = resolve }))
    const apply = vi.spyOn(taskboardApi, 'applyLongTaskSettings')
    const panel = (projectId?: string) => (
      <ToastProvider><TooltipProvider>
        <BoardSettingsPanel auth={auth} projectId={projectId} open hideTrigger />
      </TooltipProvider></ToastProvider>
    )
    const { rerender } = render(panel())
    await screen.findByTestId('board-settings-save')
    expect(screen.queryByText('应用长任务设置')).toBeNull()
    rerender(panel('p1'))
    const button = await screen.findByRole('button', { name: '应用长任务设置' })
    const input = screen.getByLabelText('同时执行上限')
    fireEvent.change(input, { target: { value: '6' } })
    expect(button).toBeDisabled()
    expect(preview).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '2' } })
    fireEvent.click(button)
    expect(preview).toHaveBeenCalledTimes(1)
    rerender(panel('p2'))
    await act(async () => { finish(plan) })
    expect(screen.queryByText('确认应用')).toBeNull()
    expect(apply).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: '应用长任务设置' })).toBeEnabled()
  })

  test('非 human 403 收口成中文', async () => {
    vi.spyOn(taskboardApi, 'getSettings').mockResolvedValue(sampleSettings())
    vi.spyOn(taskboardApi, 'patchSettings').mockRejectedValue(
      new ApiError({ status: 403, message: 'forbidden', code: 'forbidden' }),
    )
    render(
      <ToastProvider>
        <TooltipProvider>
          <BoardSettingsPanel auth={auth} />
        </TooltipProvider>
      </ToastProvider>,
    )
    fireEvent.click(screen.getByTestId('board-settings-open'))
    const save = await screen.findByTestId('board-settings-save')
    await act(async () => {
      fireEvent.click(save)
    })
    expect(await screen.findByText('当前身份无权执行此操作')).toBeInTheDocument()
  })

  test('急停开关要二次确认，取消不发请求', async () => {
    vi.spyOn(taskboardApi, 'getSettings').mockResolvedValue(sampleSettings())
    const patch = vi.spyOn(taskboardApi, 'patchSettings').mockResolvedValue({
      ok: true,
      ...sampleSettings(),
      patrolPaused: true,
    })
    render(
      <ToastProvider>
        <TooltipProvider>
          <BoardSettingsPanel auth={auth} />
        </TooltipProvider>
      </ToastProvider>,
    )
    fireEvent.click(screen.getByTestId('board-settings-open'))
    const pause = await screen.findByTestId('board-settings-pause')
    await act(async () => {
      fireEvent.click(pause)
    })
    expect(await screen.findByText('急停全部自动调度？')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '返回' }))
    })
    expect(patch).not.toHaveBeenCalled()
  })
})

function sampleProject(over: Partial<Project> = {}): Project {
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

function samplePipeline(over: Partial<import('../../lib/taskboard').Pipeline> = {}) {
  return {
    id: 'pipe1',
    projectId: 'p1',
    name: '问题单默认线',
    ticketType: 'bug' as const,
    isDefault: true,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  }
}

function mockEmptyBoard() {
  vi.spyOn(taskboardApi, 'listTickets').mockResolvedValue({ items: [], total: 0 })
  vi.spyOn(taskboardApi, 'listAgents').mockResolvedValue([
    { id: 'coding-assistant', name: '编码助手' },
    { id: 'research', name: '调研助手' },
  ])
  vi.spyOn(taskboardApi, 'getProjectBoard').mockResolvedValue({
    project: sampleProject(),
    pipeline: samplePipeline(),
    ticketType: 'bug',
    columns: [],
    inbox: [],
    backlog: { tickets: [] },
  })
}

/** 窄屏(jsdom)下顶栏的「配置」下拉:Radix 菜单用键盘打开最稳。 */
async function openConfigMenu() {
  const trigger = await screen.findByTestId('taskboard-config-menu')
  trigger.focus()
  await act(async () => {
    fireEvent.keyDown(trigger, { key: 'Enter' })
  })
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

describe('任务展示模式切换', () => {
  test('顶层统一 3 分区（任务看板 / 定时任务 / 事件触发任务），可在更多菜单切换列表视图', async () => {
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([sampleProject()])
    mockEmptyBoard()
    const onViewChange = vi.fn()
    renderBoard({ onViewChange })

    expect(await screen.findByRole('tab', { name: /任务看板/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    expect(screen.getByRole('tab', { name: /定时任务/ })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /事件触发任务/ })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '成本' })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '周报' })).not.toBeInTheDocument()

    await openConfigMenu()
    fireEvent.click(await screen.findByTestId('taskboard-layout-toggle'))
    expect(onViewChange).toHaveBeenCalledWith('list')
  })

  test('列表深链仍落在任务看板分区，并提供切回看板的菜单项', async () => {
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([sampleProject()])
    mockEmptyBoard()
    const onViewChange = vi.fn()
    renderBoard({ view: 'list', onViewChange })

    expect(await screen.findByRole('tab', { name: /任务看板/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await openConfigMenu()
    fireEvent.click(await screen.findByTestId('taskboard-layout-toggle'))
    expect(onViewChange).toHaveBeenCalledWith('board')
  })
})

describe('任务面板项目范围切换', () => {
  test('collectInboxTickets 容忍 columns.tickets 缺失', () => {
    const waiting = sampleTicket({ id: 'w1', status: 'waiting_human' })
    const rows = collectInboxTickets({
      inbox: [waiting],
      columns: [
        { tickets: undefined as unknown as Ticket[] },
        null as unknown as { tickets: Ticket[] },
        { tickets: [sampleTicket({ id: 'w2', status: 'waiting_human' })] },
      ],
    })
    expect(rows.map((t) => t.id).sort()).toEqual(['w1', 'w2'])
  })

  test('在两个 work 项目与 all/none 之间来回切换 ≥5 次不崩', async () => {
    const p1 = sampleProject({ id: 'p1', key: 'OCV5', name: 'V5 自用' })
    const p2 = sampleProject({ id: 'p2', key: 'OTHER', name: '另一个' })
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([p1, p2])
    vi.spyOn(taskboardApi, 'listTickets').mockResolvedValue({ items: [], total: 0 })
    vi.spyOn(taskboardApi, 'listAgents').mockResolvedValue([])
    vi.spyOn(taskboardApi, 'getProjectBoard').mockImplementation(async (_a, pid) => {
      const project = pid === 'p2' ? p2 : p1
      return {
        project,
        pipeline: samplePipeline({ projectId: project.id }),
        ticketType: 'bug' as const,
        // p2 模拟切换窗口里 columns.tickets 缺失：旧代码 collectInboxTickets / columns.flatMap 会抛。
        columns:
          pid === 'p2'
            ? [
                {
                  stage: sampleStage({ pipelineId: 'pipe2' }),
                  tickets: undefined as unknown as Ticket[],
                },
              ]
            : [
                {
                  stage: sampleStage(),
                  tickets: [sampleTicket({ projectId: 'p1' })],
                },
              ],
        inbox: [],
        backlog: { tickets: null as unknown as Ticket[] },
      }
    })

    const view = render(
      <ToastProvider>
        <TooltipProvider>
          <TaskboardView
            auth={auth}
            view="board"
            ticketId={null}
            onViewChange={() => {}}
            onOpenTicket={() => {}}
            onOpenMobileNav={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>,
    )

    expect(await screen.findByTestId('taskboard-root')).toBeInTheDocument()
    // 不再渲染跨站点 ProjectScopeSelect；存在 ≥2 个活跃项目时才渲染局部下拉选择器
    expect(screen.queryByTestId('project-scope-select-work')).toBeNull()
    const select = await screen.findByTestId('taskboard-project-select')
    const cycle = ['p2', 'p1', 'p2', 'p1', 'p2', 'p1'] as const
    expect(cycle.length).toBeGreaterThanOrEqual(5)
    for (const projectId of cycle) {
      await act(async () => {
        fireEvent.change(select, { target: { value: projectId } })
      })
      expect(screen.getByTestId('taskboard-root')).toBeInTheDocument()
      expect(screen.queryByText('此页面加载出错')).not.toBeInTheDocument()
      await waitFor(() => {
        expect(select).toHaveValue(projectId)
      })
    }
    view.unmount()
  })
})

describe('项目管理', () => {
  test('空库时能通过界面建项目并自动切过去（单活跃项目时不显示多余切换器）', async () => {
    let stored: ReturnType<typeof sampleProject>[] = []
    vi.spyOn(taskboardApi, 'listProjects').mockImplementation(async () => stored)
    mockEmptyBoard()
    vi.spyOn(taskboardApi, 'listAgents').mockResolvedValue([{ id: 'main', name: '主助手' }])
    const createProject = vi
      .spyOn(taskboardApi, 'createProject')
      .mockImplementation(async (_a, body) => {
        const project = sampleProject({
          id: 'p-new',
          key: body.key,
          name: body.name,
          description: body.description ?? null,
        })
        stored = [project]
        return { ok: true, project }
      })

    renderBoard()
    expect(await screen.findByText('还没有工作项目')).toBeInTheDocument()
    expect(screen.queryByTestId('taskboard-project-select')).toBeNull()

    // jsdom 是窄屏:项目 / 流水线 / 模板 / 护栏四个入口收在「配置」菜单里(审计 T-10)。
    await openConfigMenu()
    fireEvent.click(await screen.findByTestId('project-create-open'))
    await screen.findByTestId('project-create')
    fireEvent.change(screen.getByTestId('project-key'), { target: { value: 'ocv5' } })
    fireEvent.change(screen.getByTestId('project-name'), { target: { value: 'V5 自用' } })
    const builtinSelect = screen.getByTestId('builtin-execution-agent')
    await waitFor(() => {
      if (builtinSelect.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(builtinSelect)
      }
      expect(screen.getByRole('option', { name: '主助手' })).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('option', { name: '主助手' }))
    await act(async () => {
      fireEvent.click(screen.getByTestId('project-create-submit'))
    })

    await waitFor(() => {
      expect(createProject).toHaveBeenCalledWith(
        auth,
        expect.objectContaining({
          key: 'OCV5',
          name: 'V5 自用',
          description: null,
          executionAgentId: 'main',
        }),
      )
    })
    await waitFor(() => {
      expect(taskboardApi.getProjectBoard).toHaveBeenCalledWith(auth, 'p-new', undefined)
    })
    expect(screen.queryByText('还没有工作项目')).not.toBeInTheDocument()
    // 仅有 1 个活跃项目时隐藏项目切换器
    expect(screen.queryByTestId('taskboard-project-select')).toBeNull()
  })

  test('归档项目默认不出现在下拉里；≤1 个活跃项目隐藏切换器，≥2 个活跃项目才展示局部下拉', async () => {
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([
      sampleProject({ id: 'p1', key: 'OCV5', name: '在用' }),
      sampleProject({ id: 'p-arch', key: 'OLD', name: '旧项目', archivedAt: 99 }),
    ])
    mockEmptyBoard()
    renderBoard()
    await waitFor(() => {
      expect(taskboardApi.getProjectBoard).toHaveBeenCalledWith(auth, 'p1', undefined)
    })
    expect(screen.queryByTestId('taskboard-project-select')).toBeNull()

    cleanup()
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([
      sampleProject({ id: 'p1', key: 'OCV5', name: '在用' }),
      sampleProject({ id: 'p2', key: 'DOCS', name: '文档站' }),
      sampleProject({ id: 'p-arch', key: 'OLD', name: '旧项目', archivedAt: 99 }),
    ])
    mockEmptyBoard()
    renderBoard()
    const select = await screen.findByTestId('taskboard-project-select')
    await waitFor(() => {
      if (select.getAttribute('aria-expanded') !== 'true') {
        fireEvent.click(select)
      }
      const values = [...document.querySelectorAll('[role="option"]')].map((o) =>
        o.getAttribute('data-value'),
      )
      expect(values).toContain('p1')
      expect(values).toContain('p2')
      expect(values).not.toContain('p-arch')
    })
  })
})

describe('流水线 / 阶段配置', () => {
  function mockStageApis(stageOver: Partial<PipelineStage> = {}) {
    const pipeline = samplePipeline()
    const stage = sampleStage({
      id: 's1',
      pipelineId: pipeline.id,
      name: '定位根因',
      kind: 'ai',
      agentId: 'coding-assistant',
      promptTemplate: '查根因',
      patrolCron: '*/30 9-19 * * 1-5',
      patrolEnabled: true,
      ...stageOver,
    })
    vi.spyOn(taskboardApi, 'listPipelines').mockResolvedValue([pipeline])
    vi.spyOn(taskboardApi, 'getPipeline').mockResolvedValue({ pipeline, stages: [stage] })
    vi.spyOn(taskboardApi, 'listAgents').mockResolvedValue([
      { id: 'coding-assistant', name: '编码助手' },
      { id: 'research', name: '调研助手' },
    ])
    vi.spyOn(api, 'getPublicModels').mockResolvedValue({
      models: [
        { id: 'glm-5.2', display_name: 'GLM 5.2' },
        { id: 'deepseek-v4-pro', display_name: 'DeepSeek V4 Pro' },
      ],
      lockedModels: [],
    })
    return { pipeline, stage }
  }

  async function openStageEditor() {
    render(
      <ToastProvider>
        <TooltipProvider>
          <StageSettings auth={auth} projectId="p1" />
        </TooltipProvider>
      </ToastProvider>,
    )
    fireEvent.click(screen.getByTestId('stage-settings-open'))
    await screen.findByTestId('stage-settings')
    const edit = await screen.findByTestId('stage-edit-s1')
    await act(async () => {
      fireEvent.click(edit)
    })
    await screen.findByTestId('stage-editor-s1')
  }

  test('阶段配置能加载模型下拉，留空表示用 agent 默认', async () => {
    mockStageApis({ model: null })
    await openStageEditor()
    const modelSelect = screen.getByLabelText('模型覆盖')
    fireEvent.click(modelSelect)
    const optionEls = [...document.querySelectorAll('[role="option"]')]
    const values = optionEls.map((o) => o.getAttribute('data-value'))
    const labels = optionEls.map((o) => o.textContent)
    expect(values).toContain('')
    expect(values).toContain('glm-5.2')
    expect(values).toContain('deepseek-v4-pro')
    expect(labels.some((t) => t?.includes('留空'))).toBe(true)
    expect(modelSelect).toHaveAttribute('data-value', '')
    expect(api.getPublicModels).toHaveBeenCalled()
  })

  test('阶段配置能加载 agent 下拉，hidden agent 不出现', async () => {
    mockStageApis()
    await openStageEditor()
    const agentSelect = screen.getByLabelText('绑定专家')
    fireEvent.click(agentSelect)
    const values = [...document.querySelectorAll('[role="option"]')].map((o) =>
      o.getAttribute('data-value'),
    )
    expect(values).toContain('coding-assistant')
    expect(values).toContain('research')
    expect(values).not.toContain('hidden-reviewer')
    expect(screen.queryByText('hidden-reviewer')).not.toBeInTheDocument()
    expect(taskboardApi.listAgents).toHaveBeenCalled()
  })

  test('重试次数不含首次，显式 0 可保存，空值不应误设为零', async () => {
    const { stage } = mockStageApis({ maxRetries: 2, onFailure: 'retry' })
    const patch = vi.spyOn(taskboardApi, 'patchStage').mockResolvedValue({ ok: true, stage })
    await openStageEditor()
    expect(screen.getByText(/重试次数不含首次执行/)).toBeInTheDocument()
    const input = screen.getByLabelText('重试次数')
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.click(screen.getByTestId('stage-save-s1'))
    expect(await screen.findByText('重试次数须为非负整数')).toBeInTheDocument()
    expect(patch).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '0' } })
    await act(async () => { fireEvent.click(screen.getByTestId('stage-save-s1')) })
    await waitFor(() => expect(patch.mock.calls[0]?.[2]).toMatchObject({ maxRetries: 0 }))
  })

  test('修改 stage 的 agentId / promptTemplate / patrolCron 会发出正确的 PATCH', async () => {
    mockStageApis()
    const patchStage = vi.spyOn(taskboardApi, 'patchStage').mockResolvedValue({
      ok: true,
      stage: sampleStage({
        id: 's1',
        agentId: 'research',
        promptTemplate: '新提示词',
        patrolCron: '0 10 * * 1-5',
      }),
    })
    await openStageEditor()
    fireEvent.click(screen.getByLabelText('绑定专家'))
    fireEvent.click(document.querySelector('[role="option"][data-value="research"]')!)
    fireEvent.change(screen.getByLabelText('提示词模板'), { target: { value: '新提示词' } })
    fireEvent.change(screen.getByLabelText('自动调度表达式'), { target: { value: '0 10 * * 1-5' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('stage-save-s1'))
    })
    await waitFor(() => {
      expect(patchStage).toHaveBeenCalled()
    })
    const body = patchStage.mock.calls[0]?.[2]
    expect(body).toEqual(
      expect.objectContaining({
        agentId: 'research',
        promptTemplate: '新提示词',
        patrolCron: '0 10 * * 1-5',
        model: null,
      }),
    )
    expect(patchStage.mock.calls[0]?.[1]).toBe('s1')
  })

  test('kind=human 时巡检 cron 被挡住', async () => {
    mockStageApis({ kind: 'ai', patrolCron: '*/30 * * * *', patrolEnabled: true })
    const patchStage = vi.spyOn(taskboardApi, 'patchStage').mockResolvedValue({
      ok: true,
      stage: sampleStage({ id: 's1', kind: 'human', patrolCron: null, patrolEnabled: false }),
    })
    await openStageEditor()
    fireEvent.click(screen.getByLabelText('阶段类型'))
    fireEvent.click(document.querySelector('[role="option"][data-value="human"]')!)
    expect(screen.getByLabelText('自动调度表达式')).toBeDisabled()
    expect(screen.getByLabelText('启用自动调度')).toBeDisabled()
    expect(screen.getByText(/人工阶段不参与自动调度/)).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByTestId('stage-save-s1'))
    })
    await waitFor(() => {
      expect(patchStage).toHaveBeenCalled()
    })
    expect(patchStage.mock.calls[0]?.[2]).toEqual(
      expect.objectContaining({
        kind: 'human',
        patrolCron: null,
        patrolEnabled: false,
        agentId: null,
      }),
    )
  })

  test('保存遇 409 时提示并重读；本地草稿不再被静默丢掉，可一键载入最新', async () => {
    const { pipeline, stage } = mockStageApis()
    const listPipelines = vi.spyOn(taskboardApi, 'listPipelines')
    const getPipeline = vi.spyOn(taskboardApi, 'getPipeline')
    vi.spyOn(taskboardApi, 'patchStage').mockRejectedValue(
      new ApiError({ status: 409, message: 'version conflict', code: 'version_conflict' }),
    )
    await openStageEditor()
    const pipelinesBefore = listPipelines.mock.calls.length
    const getBefore = getPipeline.mock.calls.length
    // 服务端在我们编辑期间改了这个阶段;重读后返回的是对方的版本。
    getPipeline.mockResolvedValue({
      pipeline,
      stages: [{ ...stage, promptTemplate: '对方改过的模板', updatedAt: 2 }],
    })
    fireEvent.change(screen.getByLabelText('提示词模板'), { target: { value: '我的本地修改' } })
    await act(async () => {
      fireEvent.click(screen.getByTestId('stage-save-s1'))
    })
    expect(await screen.findByText('配置已被其他人更新，已重新加载')).toBeInTheDocument()
    await waitFor(() => {
      expect(listPipelines.mock.calls.length).toBeGreaterThan(pipelinesBefore)
      expect(getPipeline.mock.calls.length).toBeGreaterThan(getBefore)
    })
    expect(getPipeline).toHaveBeenCalledWith(auth, pipeline.id)
    // 审计 T-12:重载不再 remount 编辑器,我的草稿还在,并提示对方改过、可载入最新。
    expect(screen.getByLabelText('提示词模板')).toHaveValue('我的本地修改')
    const stale = await screen.findByTestId('stage-stale-s1')
    expect(stale).toHaveTextContent('刚被别处更新过')
    fireEvent.click(within(stale).getByRole('button', { name: /载入最新/ }))
    expect(screen.getByLabelText('提示词模板')).toHaveValue('对方改过的模板')
    expect(screen.queryByTestId('stage-stale-s1')).not.toBeInTheDocument()
  })

  test('写操作重载后，已展开的阶段编辑器不丢草稿；关闭抽屉前会拦一下', async () => {
    const { pipeline, stage } = mockStageApis()
    const s2 = sampleStage({ id: 's2', pipelineId: pipeline.id, name: '自验', ordinal: 1 })
    vi.spyOn(taskboardApi, 'getPipeline').mockResolvedValue({ pipeline, stages: [stage, s2] })
    const reorder = vi
      .spyOn(taskboardApi, 'reorderStages')
      .mockResolvedValue({ ok: true, items: [s2, stage] })
    await openStageEditor()
    fireEvent.change(screen.getByLabelText('阶段名称'), { target: { value: '改了名字还没保存' } })
    expect(screen.getByTestId('stage-editor-s1')).toHaveAttribute('data-dirty', 'true')
    // 点另一个阶段的「上移」触发 reload:以前整个编辑器 remount、草稿归零(审计 T-12)。
    await act(async () => {
      fireEvent.click(screen.getByTestId('stage-up-s2'))
    })
    await waitFor(() => expect(reorder).toHaveBeenCalledTimes(1))
    expect(screen.getByLabelText('阶段名称')).toHaveValue('改了名字还没保存')
    // 关闭抽屉:有未保存修改先确认;「继续编辑」留下,「放弃修改并关闭」才关。
    fireEvent.click(screen.getByTestId('stage-settings-close'))
    expect(await screen.findByText('有未保存的阶段修改')).toBeInTheDocument()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '继续编辑' }))
    })
    expect(screen.getByTestId('stage-settings')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('stage-settings-close'))
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: '放弃修改并关闭' }))
    })
    await waitFor(() => expect(screen.queryByTestId('stage-settings')).not.toBeInTheDocument())
  })

  test('listPipelines / patchStage / listAgents 走真实端点', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const path = String(url)
      if (path.startsWith('/api/board/pipelines?')) return ok({ items: [] })
      if (path === '/api/board/pipelines' && init?.method === 'POST') {
        return ok({ ok: true, pipeline: samplePipeline() }, 201)
      }
      if (path.includes('/stages') && init?.method === 'POST') {
        return ok({ ok: true, stage: sampleStage() }, 201)
      }
      if (path.startsWith('/api/board/stages/') && init?.method === 'PATCH') {
        return ok({ ok: true, stage: sampleStage() })
      }
      if (path === '/api/board/agents') return ok({ items: [] })
      if (path.startsWith('/api/board/projects/') && init?.method === 'PATCH') {
        return ok({ ok: true, project: sampleProject() })
      }
      return ok({ items: [] })
    })
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)

    await taskboardApi.listPipelines(auth, 'p1')
    expect(String((fetchMock.mock.calls as unknown as [string][])[0]?.[0])).toBe(
      '/api/board/pipelines?projectId=p1',
    )
    await taskboardApi.patchStage(auth, 's1', { agentId: 'research', promptTemplate: 'x' })
    const patchCall = (fetchMock.mock.calls as unknown as [string, RequestInit][]).find(
      (c) => c[1]?.method === 'PATCH' && String(c[0]).includes('/stages/'),
    )
    expect(patchCall?.[0]).toBe('/api/board/stages/s1')
    expect(JSON.parse(String(patchCall?.[1]?.body))).toEqual({
      agentId: 'research',
      promptTemplate: 'x',
    })
    await taskboardApi.listAgents(auth)
    expect(
      (fetchMock.mock.calls as unknown as [string][]).some((c) => c[0] === '/api/board/agents'),
    ).toBe(true)
    await taskboardApi.patchProject(auth, 'p1', { name: '改名' })
    const projPatch = (fetchMock.mock.calls as unknown as [string, RequestInit][]).find(
      (c) => c[1]?.method === 'PATCH' && String(c[0]).includes('/projects/'),
    )
    expect(projPatch?.[0]).toBe('/api/board/projects/p1')
  })

  test('reorderStages PUT /reorder', async () => {
    const fetchMock = vi.fn(async () => ok({ ok: true, items: [] }))
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch)
    await taskboardApi.reorderStages(auth, 'pipe1', ['s2', 's1'])
    expect(String((fetchMock.mock.calls as unknown as [string, RequestInit][])[0]?.[0])).toBe(
      '/api/board/pipelines/pipe1/reorder',
    )
    expect((fetchMock.mock.calls as unknown as [string, RequestInit][])[0]?.[1]?.method).toBe('PUT')
    expect(
      JSON.parse(
        String((fetchMock.mock.calls as unknown as [string, RequestInit][])[0]?.[1]?.body),
      ),
    ).toEqual({
      orderedIds: ['s2', 's1'],
    })
  })
})

describe('TaskboardView 顶栏克制菜单', () => {
  test('更多菜单仅收纳列表切换与项目管理，不暴露工程重型流水线/护栏概念', async () => {
    vi.spyOn(taskboardApi, 'listProjects').mockResolvedValue([sampleProject()])
    mockEmptyBoard()
    renderBoard()
    const toolbar = await screen.findByTestId('taskboard-responsive-toolbar')
    expect(within(toolbar).queryByText('阶段')).not.toBeInTheDocument()
    expect(toolbar.querySelector('.text-\\[10px\\]')).toBeNull()
    await waitFor(() => expect(screen.getByTestId('ticket-create-toggle')).toBeEnabled())
    await openConfigMenu()
    expect(await screen.findByTestId('taskboard-layout-toggle')).toHaveTextContent('切换为列表视图')
    expect(screen.getByTestId('project-edit-open')).toHaveTextContent('项目管理')
    expect(screen.getByTestId('project-create-open')).toHaveTextContent('新建项目')
    expect(screen.queryByTestId('stage-settings-open')).not.toBeInTheDocument()
    expect(screen.queryByTestId('template-library-open')).not.toBeInTheDocument()
    expect(screen.queryByTestId('board-settings-open')).not.toBeInTheDocument()
  })
})

describe('pickInitialProject', () => {
  const e2e = {
    id: 'e2e',
    key: 'E2E',
    name: '冒烟',
    archivedAt: null as number | null,
  }
  const testProj = {
    id: 'test',
    key: 'TEST',
    name: 'V5个人版',
    archivedAt: null as number | null,
  }

  test('记住上次项目优先；否则跳过 E2E 冒烟项', () => {
    expect(pickInitialProject([e2e, testProj], null)?.id).toBe('test')
    expect(pickInitialProject([e2e, testProj], 'e2e')?.id).toBe('e2e')
    expect(pickInitialProject([e2e], null)?.id).toBe('e2e')
    expect(pickInitialProject([{ ...testProj, archivedAt: 1 }, e2e], 'test')?.id).toBe('e2e')
  })
})

describe('modern result window ownership', () => {
  const emptyPage = () => ({
    window: 'latest-v1' as const,
    items: [],
    hasMore: false,
    nextBefore: null,
    head: 'fixture-revision',
    unchanged: false,
  })
  test('reopening the same ticket retries a discarded full-result response and preserves old-created paid output', async () => {
    const ticket = sampleTicket({ status: 'blocked' })
    const execution = sampleRun({
      status: 'failed',
      outputMd: undefined,
      createdAt: 1,
      settling: false,
      actualModels: ['actual-paid'],
    })
    vi.spyOn(taskboardApi, 'getTicketDetail').mockResolvedValue({
      ticket,
      pipeline: null,
      stage: sampleStage(),
      execution,
    })
    vi.spyOn(taskboardApi, 'listTimelinePage').mockImplementation(async () => emptyPage())
    const listRuns = vi.spyOn(taskboardApi, 'listRuns')
    let release!: (run: TicketRun) => void
    const held = new Promise<TicketRun>((resolve) => {
      release = resolve
    })
    const full = {
      ...execution,
      outputMd: 'OLD_CREATED_FULL_PAID_OUTPUT_END',
      costUsd: 0.02,
      costImprecise: true,
    }
    const getRun = vi
      .spyOn(taskboardApi, 'getRun')
      .mockReturnValueOnce(held)
      .mockResolvedValue(full)
    const ui = (open: boolean) => (
      <ToastProvider>
        <TooltipProvider>
          <TicketDrawer
            auth={auth}
            ticket={ticket}
            ticketRef={ticket.identifier}
            open={open}
            desktop
            agents={[]}
            stages={[sampleStage()]}
            sessionIds={[]}
            onClose={() => {}}
            onReconcile={() => {}}
            onTicketUpdated={() => {}}
          />
        </TooltipProvider>
      </ToastProvider>
    )
    const view = render(ui(true))
    await waitFor(() => expect(getRun).toHaveBeenCalledTimes(1))
    view.rerender(ui(false))
    view.rerender(ui(true))
    await waitFor(() => expect(taskboardApi.getTicketDetail).toHaveBeenCalledTimes(2))
    await act(async () => {
      release(full)
      await held
    })
    expect(await screen.findByText('OLD_CREATED_FULL_PAID_OUTPUT_END')).toBeInTheDocument()
    expect(getRun).toHaveBeenCalledTimes(2)
    expect(listRuns).not.toHaveBeenCalled()
    expect(screen.getByTestId('ticket-run-models')).toHaveTextContent('actual-paid')
  })

  test('an acknowledged comment survives an already in-flight older latest window', async () => {
    const ticket = sampleTicket()
    vi.spyOn(taskboardApi, 'getTicketDetail').mockResolvedValue({
      ticket,
      pipeline: null,
      stage: sampleStage(),
      execution: null,
    })
    let release!: (page: ReturnType<typeof emptyPage>) => void
    const held = new Promise<ReturnType<typeof emptyPage>>((resolve) => {
      release = resolve
    })
    const pages = vi
      .spyOn(taskboardApi, 'listTimelinePage')
      .mockResolvedValueOnce(emptyPage())
      .mockReturnValueOnce(held)
      .mockResolvedValue(emptyPage())
    const saved = sampleComment({ id: 'server-saved', body: 'ACK_COMMENT_MUST_SURVIVE' })
    vi.spyOn(taskboardApi, 'comment').mockResolvedValue({ ok: true, comment: saved })
    renderDrawer(ticket)
    await waitFor(() => expect(pages).toHaveBeenCalledTimes(1))
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(pages).toHaveBeenCalledTimes(2))
    fireEvent.change(screen.getByTestId('ticket-drawer-comment'), { target: { value: saved.body } })
    fireEvent.click(screen.getByTestId('ticket-drawer-comment-submit'))
    await waitFor(() => expect(taskboardApi.comment).toHaveBeenCalledTimes(1))
    await act(async () => {
      release(emptyPage())
      await held
    })
    expect(await screen.findByText(saved.body)).toBeInTheDocument()
  })
})

test('an older settling result outside the latest window is hydrated after another run becomes current', async () => {
  const ticket = sampleTicket({ status: 'running' })
  const old = sampleRun({
    id: 'older-paid',
    status: 'timeout',
    createdAt: 1,
    outputMd: null,
    settling: true,
  })
  let execution = old
  vi.spyOn(taskboardApi, 'getTicketDetail').mockImplementation(async () => ({
    ticket,
    pipeline: null,
    stage: sampleStage(),
    execution,
  }))
  vi.spyOn(taskboardApi, 'listTimelinePage')
    .mockResolvedValueOnce({
      window: 'latest-v1',
      items: [{ kind: 'run', createdAt: 1, run: old }],
      head: 'rev1',
      unchanged: false,
      hasMore: true,
      nextBefore: 'cursor',
    })
    .mockResolvedValue({
      window: 'latest-v1',
      items: [],
      head: 'rev1',
      unchanged: true,
      hasMore: true,
      nextBefore: 'cursor',
    })
  const getRun = vi
    .spyOn(taskboardApi, 'getRun')
    .mockResolvedValue({ ...old, settling: false, outputMd: 'OLD_OUTSIDE_WINDOW_PAID_END' })
  renderDrawer(ticket)
  await screen.findByTestId('ticket-run-settling')
  expect(getRun).not.toHaveBeenCalled()
  execution = sampleRun({ id: 'new-running', status: 'running', outputMd: null, settling: false })
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  expect(await screen.findByText('OLD_OUTSIDE_WINDOW_PAID_END')).toBeInTheDocument()
  expect(getRun).toHaveBeenCalledWith(auth, old.id)
  expect(screen.queryByTestId('ticket-run-settling')).not.toBeInTheDocument()
  expect(screen.getByTestId('ticket-drawer-stop')).toBeEnabled()
})

test('nonempty paid output still settling is refreshed by exact old run id', async () => {
  const ticket = sampleTicket({ status: 'running' })
  const old = sampleRun({
    id: 'settling-paid',
    status: 'succeeded',
    createdAt: 1,
    outputMd: 'PAID_BODY_BEFORE_CONTROL_FINISH',
    settling: true,
  })
  const current = sampleRun({ id: 'other-running', status: 'running', outputMd: null })
  vi.spyOn(taskboardApi, 'getTicketDetail').mockResolvedValue({
    ticket,
    pipeline: null,
    stage: sampleStage(),
    execution: current,
  })
  vi.spyOn(taskboardApi, 'listTimelinePage').mockResolvedValue({
    window: 'latest-v1',
    items: [{ kind: 'run', createdAt: old.createdAt, run: old }],
    head: 'fixture',
    unchanged: false,
    hasMore: false,
    nextBefore: null,
  })
  const getRun = vi
    .spyOn(taskboardApi, 'getRun')
    .mockResolvedValue({ ...old, settling: false, outputMd: 'PAID_BODY_FINAL_END' })
  renderDrawer(ticket)
  expect(await screen.findByText('PAID_BODY_FINAL_END')).toBeInTheDocument()
  expect(getRun).toHaveBeenCalledWith(auth, old.id)
  expect(screen.queryByTestId('ticket-run-settling')).not.toBeInTheDocument()
})
